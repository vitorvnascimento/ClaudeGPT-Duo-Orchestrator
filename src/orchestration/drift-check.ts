// Conferência pós-tarefa do Gemini no Windows ligada à delegação, ao cancelamento e à recuperação.
// Decisão do dono (2026-11-23, "Só avisa"): reporta, não falha a tarefa, não reverte nada; o apply pede --ack-drift.
// Falha fechado: task.drift nasce "pending" antes do spawn e só vira "complete" com o fim do executor confirmado.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPidAlive } from "../adapters/process.js";
import { duoDir } from "../paths.js";
import { withFileLock, writeJsonAtomic, type Store } from "../state/store.js";
import type { Task, TaskDrift } from "../state/types.js";
import { compareDrift, takeDriftSnapshot, type DriftApply, type DriftSnapshot } from "./drift.js";

export const DRIFT_MARKER = "drift-pending.json";
export const DRIFT_INCOMPLETE = "post-run check incomplete";
const DRIFT_PREFIX = "checkout drift during the Gemini attempt";
/** siblingErrors: a lista de worktrees irmãs falhou no retrato "antes"; irmãs achadas depois não são comparáveis */
export type DriftMarker = { attemptId: string; state: "pending"; startedAt: string; checkouts: string[]; siblingErrors: boolean; configRoots: string[]; before: DriftSnapshot };

const F5_DOT = /^\.(gemini|codeium|antigravity|windsurf)/i;
const F5_APP = /antigravity|gemini|codeium|windsurf/i;
const errCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errCode(error));
const emptyDrift = (attemptId: string, status: TaskDrift["status"], incomplete: boolean): TaskDrift =>
  ({ attemptId, status, changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete });

/** PID do executor nunca registrado (a ponte caiu antes do onSpawn): pode estar vivo. */
export const executorMaybeAlive = (child: number | null) => child === null || isPidAlive(child);

/**
 * Raízes de config reais do agy (F5), do ambiente original (antes do perfil privado): %USERPROFILE%\.gemini, as
 * pastas-ponto de agentes do perfil e as entradas de %APPDATA% e %LOCALAPPDATA% com nome de agente.
 * Pasta que não lista por outro motivo que ausência vira erro (o retrato fica incompleto, nunca limpo).
 */
export function geminiConfigRoots(env: NodeJS.ProcessEnv): { roots: string[]; errors: string[] } {
  const roots = new Set<string>(), errors: string[] = [];
  const list = (dir: string, re: RegExp) => {
    try { for (const n of readdirSync(dir)) if (re.test(n)) roots.add(join(dir, n)); }
    catch (error) { if (!missing(error)) errors.push(`${dir}: ${errCode(error)}`); }
  };
  // Raiz obrigatória que não dá para determinar: a conferência não cobre o perfil real e não pode sair completa.
  if (env.USERPROFILE) { roots.add(join(env.USERPROFILE, ".gemini")); list(env.USERPROFILE, F5_DOT); }
  else errors.push("USERPROFILE ausente: o perfil real do Gemini não foi conferido");
  for (const [name, dir] of [["APPDATA", env.APPDATA], ["LOCALAPPDATA", env.LOCALAPPDATA]] as const) {
    if (dir) list(dir, F5_APP); else errors.push(`${name} ausente: as configs de agente dali não foram conferidas`);
  }
  return { roots: [...roots].sort(), errors };
}

/** Identidade do checkout no disco (caixa e separador canônicos, C:\repo = c:/repo); sem a pasta, só a grafia
 * normalizada. Decide se dois caminhos são o mesmo checkout; as chaves gravadas no marcador nunca são reescritas. */
const checkoutId = (p: string): string => { try { return realpathSync.native(p); } catch { return resolve(p); } };

/** Checkout principal e worktrees irmãs em .duo/worktrees (a desta tarefa fica de fora: é onde o Gemini escreve). */
export function driftCheckouts(projectRoot: string, ownWorktree: string | null): { checkouts: string[]; errors: string[] } {
  const own = ownWorktree ? checkoutId(ownWorktree) : null;
  const root = checkoutId(projectRoot);
  const dir = join(duoDir(root), "worktrees");
  const checkouts = [root], errors: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch (error) { if (!missing(error)) errors.push(`${dir}: ${errCode(error)}`); }
  for (const n of names) {
    const p = join(dir, n);
    // .git inacessível não é ausência: entra como checkout, e a falha do git deixa o retrato incompleto
    try { lstatSync(join(p, ".git")); } catch (error) { if (missing(error)) continue; errors.push(`${p}: ${errCode(error)}`); }
    // Chave = o caminho da irmã (se uma junção some e o destino fica, o sumiço aparece); identidade só para comparar.
    if (checkoutId(p) !== own) checkouts.push(p);
  }
  return { checkouts, errors };
}

function snapshot(checkouts: string[], configRoots: string[], env: NodeJS.ProcessEnv, extraErrors: string[] = [], recheck: string[] = []): { snap: DriftSnapshot; roots: string[] } {
  const found = geminiConfigRoots(env);
  const roots = [...new Set([...configRoots, ...found.roots])].sort();
  const snap = takeDriftSnapshot({ checkouts, configRoots: roots, recheck });
  snap.errors.push(...extraErrors);
  // descoberta de raízes que falhou: as que faltarem neste retrato não contam como criadas nem removidas
  if (found.errors.length) { snap.errors.push(...found.errors); snap.blind = true; }
  return { snap, roots };
}

const unresolved = (d: TaskDrift) => d.changed.length > 0 || d.incomplete || d.status !== "complete";

/** Todas as conferências da task ainda sem resolução (tentativa atual e retomadas anteriores) e marcador pendente. */
export function driftOutstanding(task: Task): { changed: string[]; incomplete: boolean; sources: string[] } | null {
  // fonte de cada aviso (campo do task.json) para o revisor achar a evidência completa
  const entries = [...(task.driftHistory ?? []).map((d, i) => [d, `driftHistory[${i}]`] as const), ...(task.drift ? [[task.drift, "drift"] as const] : [])].filter(([d]) => unresolved(d));
  const marker = hasDriftMarker(task);
  if (!entries.length && !marker) return null;
  return {
    changed: [...new Set(entries.flatMap(([d]) => d.changed))].sort(),
    incomplete: marker || entries.some(([d]) => d.incomplete || d.status !== "complete"),
    sources: [...entries.map(([, f]) => f), ...(marker ? [DRIFT_MARKER] : [])],
  };
}

/** Tentativa em andamento (ponte viva): o "pendente" dela é o retrato ativo, não uma conferência interrompida. */
const activeAttempt = (t: Task) => t.state === "running" && !!t.pids.bridge && isPidAlive(t.pids.bridge);

function setLimitations(task: Task): void {
  task.limitations = task.limitations.filter((l) => l !== DRIFT_INCOMPLETE && !l.startsWith(DRIFT_PREFIX));
  const all = [...(task.driftHistory ?? []), ...(task.drift ? [task.drift] : [])];
  const changed = new Set(all.flatMap((d) => d.changed));
  if (changed.size) task.limitations.push(`${DRIFT_PREFIX} (${changed.size} paths)`);
  if (all.some((d) => d.incomplete)) task.limitations.push(DRIFT_INCOMPLETE);
}

/**
 * Retrato "antes" gravado no marcador antes do spawn, e task.drift pendente (falha fechado). Uma retomada é uma
 * tentativa nova: o aviso não resolvido da anterior vai para driftHistory, nunca some.
 */
export function startDrift(task: Task, projectRoot: string, env: NodeJS.ProcessEnv, attemptId: string): DriftMarker {
  const startedAt = new Date().toISOString(); // antes do primeiro retrato: a janela de applies cobre tudo o que for visto
  const found = driftCheckouts(projectRoot, task.worktree);
  const { snap, roots } = snapshot(found.checkouts, [], env, found.errors);
  const marker: DriftMarker = { attemptId, state: "pending", startedAt, checkouts: found.checkouts, siblingErrors: found.errors.length > 0, configRoots: roots, before: snap };
  writeJsonAtomic(join(task.artifactsDir, DRIFT_MARKER), marker);
  if (task.drift && unresolved(task.drift)) task.driftHistory = [...(task.driftHistory ?? []), task.drift.status === "complete" ? task.drift : { ...task.drift, incomplete: true }];
  task.drift = emptyDrift(attemptId, "pending", true);
  return marker;
}

/**
 * Lock da conferência por task: a publicação de uma tentativa nova (retrato + task pendente) e a gravação feita pela
 * recuperação nunca se intercalam. Próprio (não o de admissão, que não é reentrante e já envolve quem chama a recuperação).
 */
export function withDriftLock<T>(task: Task, fn: () => T): T {
  return withFileLock(join(task.artifactsDir, "drift.lock"), 5000, fn);
}

/** Tentativa que não chegou ao spawn (bloqueio depois do retrato): nenhum executor rodou nesta tentativa. */
export function abandonDrift(task: Task, attemptId: string): void {
  removeMarkerOf(task, attemptId);
  task.drift = emptyDrift(attemptId, "complete", false);
  setLimitations(task);
}

// dicionários do retrato sem protótipo também depois do JSON (`constructor` é nome de arquivo como outro)
const reviveDicts = (_k: string, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.assign(Object.create(null) as object, v) : v);

function readMarker(task: Task): DriftMarker {
  return JSON.parse(readFileSync(join(task.artifactsDir, DRIFT_MARKER), "utf8"), reviveDicts) as DriftMarker;
}

// só apaga o marcador da própria tentativa: uma retomada pode já ter gravado o da seguinte
function removeMarkerOf(task: Task, attemptId: string): void {
  try { if (readMarker(task).attemptId !== attemptId) return; } catch (error) { if (missing(error)) return; }
  rmSync(join(task.artifactsDir, DRIFT_MARKER), { force: true });
}

function appliesInWindow(store: Store, task: Task, since: number, until: number, root: string): DriftApply[] {
  return store.listRuns().flatMap((r) => store.listTasks(r))
    .filter((t) => t.taskId !== task.taskId && t.applied && t.appliedAt && Date.parse(t.appliedAt) >= since && Date.parse(t.appliedAt) <= until)
    .map((t) => ({ taskId: t.taskId, root, files: t.verification?.filesChangedActual ?? [] }));
}

/**
 * Termina a conferência. Executor vivo ou incerto: pendente e incompleta, marcador mantido. Morto: compara, salva
 * task.drift e só então apaga o marcador. A ponte passa o retrato "antes" que guardou em memória (o executor não o
 * alcança); recuperação e cancelamento leem o marcador e só salvam se a task ainda estiver na mesma tentativa.
 */
export function finishDrift(store: Store, task: Task, env: NodeJS.ProcessEnv, opts: { executorAlive: boolean; marker?: DriftMarker; recovery?: boolean }): void {
  // O chamador confirmou a morte deste PID; nunca reconsulta (no Windows o número pode já ser de outro processo).
  const deadChild = opts.executorAlive ? null : task.pids.child;
  const commit = (drift: TaskDrift, removeMarker: boolean, corrupt = false) => {
    const apply = () => {
      let target = task;
      if (opts.recovery) {
        const fresh = store.loadTask(task.runId, task.taskId);
        if (!fresh || (fresh.drift && fresh.drift.attemptId !== drift.attemptId)) return; // outra tentativa já assumiu
        // outra recuperação já gravou o resultado desta tentativa: completo é final, nunca volta a vazio/pendente
        if (fresh.drift?.status === "complete") { task.drift = fresh.drift; task.limitations = fresh.limitations; task.driftHistory = fresh.driftHistory; return; }
        target = fresh;
      }
      const before = JSON.stringify([target.drift, target.limitations, target.pids.child]);
      target.drift = drift;
      setLimitations(target);
      // Conferência fechada com o fim do executor confirmado: o PID morto deixa de ser evidência e sai (no Windows o
      // número volta para outro processo, e um novo `duo cancel` mataria a árvore dele).
      if (drift.status === "complete" && deadChild && target.pids.child === deadChild) target.pids.child = null;
      // nada mudou (ex.: pendente a cada duo status): não regrava, a task não parece mais nova do que é
      if (JSON.stringify([target.drift, target.limitations, target.pids.child]) !== before) store.saveTask(target);
      if (target !== task) { task.drift = target.drift; task.limitations = target.limitations; task.driftHistory = target.driftHistory; task.pids.child = target.pids.child; }
      // falha ao apagar (arquivo preso no Windows) não desfaz o resultado salvo: a recuperação apaga depois
      if (removeMarker) {
        // marcador corrompido não tem attemptId legível: sai só aqui, dentro do lock e depois de confirmar a tentativa
        try { if (corrupt) rmSync(join(task.artifactsDir, DRIFT_MARKER), { force: true }); else removeMarkerOf(task, drift.attemptId); }
        catch { /* fica para a recuperação */ }
      }
    };
    if (opts.recovery) withDriftLock(task, apply); else apply();
  };
  if (opts.recovery) {
    // a task pode ter mudado desde que o chamador a leu (retomada começou outra tentativa): só segue na mesma
    const fresh = store.loadTask(task.runId, task.taskId);
    if (!fresh || fresh.drift?.attemptId !== task.drift?.attemptId) return;
    if (fresh.pids.bridge && isPidAlive(fresh.pids.bridge) && fresh.state === "running") return; // a ponte ativa termina a dela
  }
  let marker = opts.marker ?? null;
  if (!marker) {
    try { marker = readMarker(task); }
    catch (error) {
      const attemptId = task.drift?.attemptId ?? "unknown";
      if (missing(error)) {
        // retrato esperado (task.drift pendente) e sumido: incompleta, nunca limpa
        if (task.drift?.status === "pending" && !opts.executorAlive) commit(emptyDrift(attemptId, "complete", true), false);
        return;
      }
      // JSON corrompido sem executor vivo fecha incompleta; leitura transitória (arquivo preso no Windows) espera
      if (error instanceof SyntaxError && !opts.executorAlive) { commit(emptyDrift(attemptId, "complete", true), true, true); return; }
      commit(emptyDrift(attemptId, "pending", true), false);
      return;
    }
  }
  if (task.drift?.status === "complete" && task.drift.attemptId === marker.attemptId) { removeMarkerOf(task, marker.attemptId); return; }
  // marcador de outra tentativa que a registrada na task: não é desta conferência (fica, e o apply segue pedindo --ack-drift)
  if (opts.recovery && task.drift && task.drift.attemptId !== marker.attemptId) return;
  if (opts.executorAlive) { commit(emptyDrift(marker.attemptId, "pending", true), false); return; }
  // worktrees irmãs criadas durante a tentativa também entram no retrato "depois", se o "antes" conseguiu listá-las
  const found = driftCheckouts(store.projectRoot, task.worktree);
  // As grafias do marcador ficam como foram gravadas (o "antes" e as raízes do .git usam elas). A raiz de agora é
  // reconhecida pela identidade no disco (o duo status a recebe como C:/... ou c:\...); irmãs, pelo caminho da entrada
  // em .duo/worktrees: uma junção nova para uma irmã já vigiada é uma entrada nova e tem de aparecer.
  const [foundRoot, ...foundSiblings] = found.checkouts;
  const sameRoot = !!foundRoot && !!marker.checkouts[0] && checkoutId(foundRoot) === checkoutId(marker.checkouts[0]);
  const known = new Set(marker.checkouts.map((c) => resolve(c)));
  const fresh = [...(sameRoot || !foundRoot ? [] : [foundRoot]), ...foundSiblings.filter((c) => !known.has(resolve(c)))];
  const checkouts = marker.siblingErrors ? marker.checkouts : [...new Set([...marker.checkouts, ...fresh])];
  const { snap: after } = snapshot(checkouts, marker.configRoots, env, found.errors, Object.keys(marker.before.roots));
  // Cobertura pelo alvo real: um destino visto no "antes" que ainda existe no disco tem de ter sido visto de novo (por
  // qualquer entrada). Junção removida ou redirecionada com o destino de pé = edições nele sumiriam do relatório.
  // O compareDrift pareia retratos pelo caminho da entrada: o destino só está coberto se a MESMA entrada voltou a
  // apontar para ele (renomeada, removida ou redirecionada = conteúdo não comparado). Só ENOENT/ENOTDIR provam que
  // o destino sumiu; erro de acesso pode esconder edições.
  // Cobertura do conteúdo: o compareDrift pareia retratos pelo caminho da entrada. Um checkout do "antes" só foi
  // comparado se ALGUMA entrada o viu nos dois retratos (mesmo inode quando os dois têm; senão, mesmo caminho real).
  type Snap = { target?: string; targetId?: string };
  const same = (a?: Snap, b?: Snap) => !!a && !!b && (a.targetId && b.targetId ? a.targetId === b.targetId : !!a.target && a.target === b.target);
  const beforeKeys = Object.keys(marker.before.checkouts), afterKeys = Object.keys(after.checkouts);
  const coveredBy = (snap: Snap) => beforeKeys.some((k) => same(marker.before.checkouts[k], snap) && same(after.checkouts[k], snap));
  for (const co of beforeKeys) {
    const snap = marker.before.checkouts[co];
    if (!snap?.target || after.failed.includes(co) || coveredBy(snap)) continue;
    // Reapareceu sob outra entrada (movido, redirecionado) ou o caminho ainda existe: conteúdo não comparado.
    const elsewhere = afterKeys.some((k) => same(after.checkouts[k], snap));
    let gone = false;
    try { statSync(snap.target); } catch (e) { gone = ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? ""); }
    if (elsewhere || !gone) after.errors.push(`${co}: o checkout visto antes (${snap.target}) não foi comparado de novo pela mesma entrada`);
  }
  // O apply é relativo ao checkout principal: mesma grafia do retrato (o primeiro do marcador).
  const result = compareDrift(marker.before, after, appliesInWindow(store, task, Date.parse(marker.startedAt), Date.now(), marker.checkouts[0] ?? store.projectRoot));
  commit({ attemptId: marker.attemptId, status: "complete", ...result }, true);
}

/** Comparação que falhou na ponte: incompleta (o apply pede --ack-drift), nunca limpa. */
export function failDrift(task: Task, attemptId: string): void {
  if (task.drift?.attemptId === attemptId && task.drift.status === "complete") { task.drift.incomplete = true; setLimitations(task); return; } // mantém os caminhos já achados
  task.drift = emptyDrift(attemptId, "complete", true);
  setLimitations(task);
}

export const hasDriftMarker = (task: Task) => !!task.artifactsDir && existsSync(join(task.artifactsDir, DRIFT_MARKER));
/** Conferência a terminar: marcador presente ou task.drift pendente (o marcador pode ter sumido). */
export const driftNeedsSettling = (task: Task) => hasDriftMarker(task) || task.drift?.status === "pending";

/** Última tarefa gemini com aviso da conferência (duo doctor), mesmo com o executor desligado ou ausente hoje. */
export function lastGeminiDrift(store: Store): { taskId: string; changed: number; incomplete: boolean } | null {
  const hit = store.listRuns().flatMap((r) => store.listTasks(r))
    .filter((t) => t.executor === "gemini" && !activeAttempt(t) && driftOutstanding(t))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1);
  const d = hit && driftOutstanding(hit);
  return hit && d ? { taskId: hit.taskId, changed: d.changed.length, incomplete: d.incomplete } : null;
}
