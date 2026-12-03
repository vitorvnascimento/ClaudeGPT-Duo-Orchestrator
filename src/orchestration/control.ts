// Comandos de controle determinísticos: cancelamento, integração de worktree, decisões e detecção de interrupção.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, realpathSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { chainStatePath, removeChainStateSafe, type ChainClass } from "../state/gemini-state.js";
import { isPidAlive, isPidTreeAlive, killPidTree } from "../adapters/process.js";
import { loadConfig } from "../config.js";
import { captureState, componentsAreReal, git, gitBin, gitEnv, patchTouchesLink, hashPath, headCommit, patchPaths, repoRoot } from "../git.js";
import { redact } from "../redact.js";
import { inScope, isDenied, validateScope } from "../permissions/scope.js";
import { TRANSITIONS, canTransition, isTerminal, transition } from "../state/machine.js";
import { recoverSlotsLocked, withAdmission } from "../state/slots.js";
import { present, Store } from "../state/store.js";
import { driftNeedsSettling, driftOutstanding, executorMaybeAlive, finishDrift, recordChildExit, childSignalable } from "./drift-check.js";
import type { Task } from "../state/types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tasks legíveis do run: uma Chain ou task ilegível fica de fora (anotada em errors), sem parar a varredura. */
export function readableTasks(store: Store, run: Parameters<Store["listTasks"]>[0], errors: Set<string> = new Set()): Task[] {
  return store.listTaskIds(run, errors).flatMap((id) => {
    try { const t = store.loadTask(run.runId, id); if (!t) errors.add(`${id} (task.json ausente ou ilegível)`); return t ? [t] : []; }
    catch (error) { errors.add(`${id} (${(error as Error).message})`); return []; }
  });
}

/** Reconcile tasks whose bridge exited. A lost computer-use audit is terminal. */
export function refreshInterrupted(store: Store, taskId?: string, env: NodeJS.ProcessEnv = process.env): { taskId: string; orphanChild: number | null }[] {
  const found: { taskId: string; orphanChild: number | null }[] = [];
  for (const run of store.listRuns()) {
    for (const listed of readableTasks(store, run)) {
      if (taskId && listed.taskId !== taskId) continue;
      try {
      // Filtro barato na cópia listada antes de sondar e reler (históricos longos: só candidatos chegam ao disco de novo).
      const listedAdmitted = listed.needs?.includes("computer_use") && listed.state === "approved" && listed.pids.bridge !== null;
      if (listed.state !== "running" && !listedAdmitted) continue;
      if (listed.pids.bridge && isPidAlive(listed.pids.bridge)) continue;
      // Relida depois de ver a ponte morta: ela pode ter gravado o fim do executor (leaderExited) logo antes de sair.
      const task = store.loadTask(run.runId, listed.taskId);
      if (!task) continue;
      const computerUse = task.needs?.includes("computer_use");
      const admitted = computerUse && task.state === "approved" && task.pids.bridge !== null;
      if (task.state !== "running" && !admitted) continue;
      if (task.pids.bridge && isPidAlive(task.pids.bridge)) continue;
      // Uma sonda só: a mesma observação decide o órfão e a prova de fim (o número pode voltar entre duas sondas).
      const treeAlive = !!task.pids.child && isPidTreeAlive(task.pids.child);
      const orphan = childSignalable(task.pids) && treeAlive ? task.pids.child : null;
      const state = computerUse ? "failed" : "blocked";
      if (admitted) transition(task, "blocked", "a ponte saiu após a admissão e antes do início da execução");
      if (state === "failed") delete task.blockedReason;
      transition(task, state, `interrompida: o processo da ponte não está mais ativo${orphan ? ` (PID auditado ${orphan} ainda existe; verifique a identidade e a saída do processo antes de recuperar a reserva)` : ""}`);
      // fim do executor visto aqui: o PID fica como prova, mas nunca mais é sinalizado (pode ser reaproveitado)
      // Só com a árvore parada: no Windows, o fim do processo principal (leaderExited) não prova o fim dos descendentes
      if (task.pids.child && !treeAlive && !task.pids.leaderExited) task.pids.childExited = true;
      store.saveTask(task);
      const chain = store.chainForTask(task);
      const owner = chain.owner;
      const interrupted = !owner || !isPidAlive(owner.pid);
      store.updateChain(run.runId, chain.chainId, (fresh) => {
        if (interrupted && fresh.latestTaskId === task.taskId && fresh.owner?.nonce === owner?.nonce && fresh.owner?.pid === owner?.pid) {
          fresh.status = state;
          fresh.owner = null;
        }
      });
      found.push({ taskId: task.taskId, orphanChild: orphan });
      } catch { /* registro ilegível: a próxima recuperação tenta de novo, os demais seguem */ }
    }
  }
  settlePendingDrift(store, taskId, env);
  return found;
}

/**
 * Conferências pós-tarefa (Gemini no Windows) deixadas por uma ponte que não está mais ativa: termina a comparação
 * se o executor teve o fim confirmado; vivo ou incerto, fica pendente e uma recuperação posterior tenta de novo.
 */
function settlePendingDrift(store: Store, taskId: string | undefined, env: NodeJS.ProcessEnv): void {
  for (const run of store.listRuns()) {
    for (const task of readableTasks(store, run)) {
      // Registro com campos inesperados (pids nulo) falha só nesta task: o marcador fica para a próxima recuperação.
      try {
        if ((taskId && task.taskId !== taskId) || !driftNeedsSettling(task)) continue;
        if (task.pids.bridge && isPidAlive(task.pids.bridge)) continue; // a ponte ativa termina a própria conferência
        // Relida depois de ver a ponte morta: ela pode ter gravado leaderExited logo antes de cair.
        const fresh = store.loadTask(run.runId, task.taskId);
        if (!fresh || !driftNeedsSettling(fresh)) continue;
        finishDrift(store, fresh, env, { executorAlive: executorMaybeAlive(fresh.pids.child, fresh.pids.childExited, fresh.pids.leaderExited), recovery: true });
      } catch { /* fica o marcador: a próxima recuperação tenta de novo */ }
    }
  }
}

export async function cancelRun(projectRoot: string, runId: string, graceMs = 10_000, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: boolean; message: string; cancelled: string[] }> {
  const store = new Store(projectRoot);
  const run = store.loadRun(runId);
  if (!run) return { ok: false, message: `run não encontrado: ${runId}`, cancelled: [] };
  // Marca não gravada (pasta do run sem escrita) não impede parar os processos registrados: o cancel sai incompleto.
  let markError: string | null = null;
  try { store.updateRun(runId, (fresh) => { fresh.cancelled = true; fresh.nextStep = "run cancelado pelo usuário"; }); }
  catch (error) { markError = (error as Error).message; }
  // Chain ilegível: anotada, e o cancelamento segue com as demais tasks (sai incompleto no fim).
  // A task é lida e gravada mesmo com a Chain dela ilegível: o executor dela ainda precisa ser parado.
  const chainErrors = new Set<string>();
  const noteChain = (id: string, error: unknown) => chainErrors.add(`${id} (${(error as Error).message})`);
  const ids = () => store.listTaskIds(run, chainErrors);
  // Registro com JSON válido e sem a forma de uma task (id, estado, PIDs) é ilegível: entra como não cancelado.
  // Os dois PIDs têm de estar gravados (null = sem processo): campo ausente não prova que não há processo.
  const pid = (v: unknown) => v === null || (Number.isSafeInteger(v) && (v as number) > 0);
  // Marca de saída que não é booleana ("false") faria o PID valer como já encerrado: nunca sinalizado e apagado.
  const flag = (v: unknown) => v === undefined || typeof v === "boolean";
  const shaped = (t: Task | null, id: string) =>
    t && t.taskId === id && t.runId === run.runId && Object.hasOwn(TRANSITIONS, t.state) && !!t.pids && typeof t.pids === "object" && pid(t.pids.bridge) && pid(t.pids.child) && flag(t.pids.childExited) && flag(t.pids.leaderExited) ? t : null;
  const load = (id: string): Task | null => {
    if (typeof id !== "string" || !/^task-[a-z0-9-]{6,64}$/.test(id)) { chainErrors.add(`id de task inválido no run: ${JSON.stringify(id)}`); return null; }
    try { return shaped(store.loadTask(run.runId, id), id); }
    catch (error) { noteChain(id, error); try { return shaped(store.readTask(run.runId, id), id); } catch { return null; } }
  };
  // saveTask grava o task.json antes de sincronizar a Chain: a falha dela não desfaz a task gravada.
  const save = (t: Task) => { try { store.saveTask(t); } catch (error) { noteChain(t.taskId, error); } };
  const recorded = (t: Task, pid: number) => { try { return recordChildExit(store, t, pid); } catch (error) { noteChain(t.taskId, error); return false; } };
  const tasks = () => ids().map(load).filter((t): t is Task => t !== null);
  tasks(); // como o listChains: cria as Chains implícitas que faltam
  for (const id of store.chainIds(runId, chainErrors)) {
    try {
      store.updateChain(runId, id, (fresh) => {
        if (fresh.status === "running" || fresh.status === "blocked") fresh.status = "cancelled";
      });
    } catch (error) { chainErrors.add(`${id} (${(error as Error).message})`); }
  }

  // 1) pede à ponte ativa que encerre o executor e registre o checkpoint.
  for (const task of tasks()) {
    if (task.state === "running" && task.pids.bridge && isPidAlive(task.pids.bridge) && process.platform !== "win32") {
      try {
        process.kill(task.pids.bridge, "SIGTERM");
      } catch {
        /* já terminou */
      }
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && tasks().some((t) => t.state === "running" && t.pids.bridge && isPidAlive(t.pids.bridge))) {
    await sleep(200);
  }
  // 2) se não saiu (ou no Windows), encerra a árvore do executor e a ponte à força.
  const cancelled: string[] = [], unrecorded: string[] = [], skipped: string[] = [], unstopped: string[] = [], bridgeUnstopped: string[] = [];
  // Ids registrados, não tasks lidas: uma task já ilegível na listagem deixa o cancelamento incompleto.
  for (const listed of ids()) {
    // Uma falha nesta task (registro inesperado) não interrompe o cancelamento das demais: ela sai como não confirmada.
    try {
    // Relida na hora de sinalizar: outra ponte pode ter gravado o fim do executor depois da listagem. Ilegível, não
    // sinaliza nada com a cópia velha: o cancelamento sai incompleto.
    const task = load(listed);
    if (!task) { skipped.push(listed); continue; }
    // PID de executor já visto morto pode ter sido reaproveitado (no Windows, taskkill /T mataria outra árvore)
    if (task.pids.child && !task.pids.childExited) {
      // processo principal já saiu (Windows): o número pode ser de outro e os descendentes não são vistos; sem sinal,
      // o cancelamento não se diz completo
      if (!childSignalable(task.pids)) unstopped.push(task.taskId);
      // Sinal entregue não prova o fim: a prova só é gravada abaixo, depois de ver a árvore parada.
      // a árvore pode ter saído entre a conferência e o sinal: falha de kill só conta se ela continua viva
      else if (isPidTreeAlive(task.pids.child)) { if (!killPidTree(task.pids.child, "SIGKILL") && isPidTreeAlive(task.pids.child)) unstopped.push(task.taskId); }
      else if (!recorded(task, task.pids.child)) unrecorded.push(task.taskId); // guarda a primeira prova
    }
    // kill que falha porque a ponte já saiu não é falha do cancel
    if (task.state === "running" && task.pids.bridge && isPidAlive(task.pids.bridge) && !killPidTree(task.pids.bridge, "SIGKILL") && isPidAlive(task.pids.bridge)) bridgeUnstopped.push(task.taskId);
    const fresh = load(task.taskId);
    if (!fresh) { skipped.push(task.taskId); continue; } // ilegível depois do sinal: segue com as demais, cancel incompleto
    // PID gravado pelo spawn depois da primeira leitura: o executor (destacado no POSIX) sobreviveria à ponte morta.
    if (!task.pids.child && fresh.pids.child && childSignalable(fresh.pids) && isPidTreeAlive(fresh.pids.child) && !killPidTree(fresh.pids.child, "SIGKILL") && isPidTreeAlive(fresh.pids.child)) unstopped.push(fresh.taskId);
    // conferência pós-tarefa antes de limpar o PID: o fim confirmado do executor é a prova que ela precisa
    if (driftNeedsSettling(fresh) && !(fresh.pids.bridge && isPidAlive(fresh.pids.bridge))) {
      try { finishDrift(store, fresh, env, { executorAlive: executorMaybeAlive(fresh.pids.child, fresh.pids.childExited, fresh.pids.leaderExited), recovery: true }); }
      catch { /* fica o marcador: a recuperação tenta de novo */ }
    }
    // Fim visto aqui fica gravado mesmo em task já terminal (um segundo cancel): o número pode voltar a outro processo.
    // Uma observação só: se a árvore já parou, grava; SIGKILL não pode ser ignorado, e o PID sem marca segue
    // sinalizável para o próximo cancel/status (esperar aqui travaria o loop de eventos de quem é pai do executor).
    if (fresh.pids.child && !fresh.pids.childExited && !fresh.pids.leaderExited && !isPidTreeAlive(fresh.pids.child) && !recorded(fresh, fresh.pids.child)) unrecorded.push(fresh.taskId);
    // Ponte que sobreviveu ao kill: a task fica running para o próximo duo cancel tentar de novo.
    if (!bridgeUnstopped.includes(fresh.taskId) && !isTerminal(fresh.state) && canTransition(fresh.state, "cancelled")) {
      transition(fresh, "cancelled", "cancelado pelo usuário (duo cancel)");
      // Não descarte a evidência de um executor que ainda sobrevive ao cancelamento.
      // PID morto fica enquanto a conferência pós-tarefa não fechar: é a prova do fim do executor para a recuperação
      if (fresh.pids.child && fresh.pids.childExited && !driftNeedsSettling(fresh)) fresh.pids.child = null;
      save(fresh);
    }
    // Só conta o que está gravado: a gravação do task.json pode ter falhado (pasta sem escrita) com a transição feita na memória.
    if (fresh.state === "cancelled") { if (store.readTask(run.runId, fresh.taskId)?.state === "cancelled") cancelled.push(fresh.taskId); else skipped.push(fresh.taskId); }
    } catch { skipped.push(listed); }
  }
  store.telemetry({ event: "run_cancelled", runId, tasks: cancelled });
  // Sem a marca gravada, um cancel futuro poderia sinalizar o número reaproveitado: o cancelamento não se diz completo.
  // Só conta o que ainda está pendente no disco (uma gravação posterior pode ter marcado ou limpado o PID).
  const pending = [...new Set(unrecorded)].filter((id) => { const t = load(id); return !t || childSignalable(t.pids); });
  // Task pulada (ilegível no laço) nunca passou pela transição: só sai da lista se já estiver terminal e sem PID sinalizável.
  const notCancelled = skipped.filter((id) => { const t = load(id); return !t || !isTerminal(t.state) || (t.pids.child !== null && !t.pids.childExited); });
  // Executor decidido pelo registro final: fim completo gravado limpa; só o fim do principal (Windows) segue incompleto.
  const execOpen = ids().filter((id) => { const t = load(id); return !t || (!!t.pids.child && !t.pids.childExited && (!!t.pids.leaderExited || unstopped.includes(id))); });
  unrecorded.length = 0; unrecorded.push(...new Set([...pending, ...notCancelled, ...execOpen, ...bridgeUnstopped]));
  const mark = markError ? ` A marca de cancelamento do run não foi gravada (${markError}): uma ponte ativa não a vê; rode duo cancel de novo depois de liberar a escrita.` : "";
  if (chainErrors.size) return { ok: false, message: `run ${runId} cancelado nas tasks legíveis, mas não foi possível ler a Chain ${[...chainErrors].join(", ")}${unrecorded.length ? ` nem confirmar ${unrecorded.join(", ")}` : ""}; confira esses processos à mão antes de rodar duo cancel de novo${mark}`, cancelled };
  if (unrecorded.length) return { ok: false, message: `run ${runId} cancelado, mas não foi possível ler a task, encerrar o executor ou gravar o fim dele em ${unrecorded.join(", ")}; confira esses processos à mão antes de rodar duo cancel de novo${mark}`, cancelled };
  if (markError) return { ok: false, message: `run ${runId}: tasks canceladas.${mark}`, cancelled };
  return { ok: true, message: `run ${runId} cancelado`, cancelled };
}

/** Integra o patch de um worktree somente se a base não mudou. Nunca força nem descarta mudanças do usuário. */
export function applyTask(projectRoot: string, taskId: string, env: NodeJS.ProcessEnv = process.env, opts: { ackDrift?: boolean } = {}): { ok: boolean; message: string } {
  return withAdmission(projectRoot, () => {
    const slots = recoverSlotsLocked(projectRoot);
    if (slots.some((slot) => slot.exclusive)) {
      return { ok: false, message: "um executor exclusivo está ativo; aguarde ele terminar para aplicar" };
    }
    if (slots.some((slot) => slot.isolation === "in-place")) {
      return { ok: false, message: "um executor in-place está ativo; aplique depois que ele terminar" };
    }
    const r = applyAdmitted(projectRoot, taskId, opts.ackDrift === true);
    if (r.ok) dropGeminiState(projectRoot, taskId, env);
    return r;
  });
}

/**
 * A conversa nativa do gemini só serve para retomar; quando a cadeia é decidida (apply/accept) por qualquer executor,
 * o HOME privado dela é apagado (uma tentativa gemini antes de um fallback para Claude/Codex também deixa estado).
 */
function dropGeminiState(projectRoot: string, taskId: string, env: NodeJS.ProcessEnv): void {
  const store = new Store(projectRoot);
  const task = store.findTask(taskId);
  if (!task) return;
  // Id da cadeia vem do registro da cadeia (não de campos livres da task); o caminho é sempre recalculado.
  const chain = store.loadChain(task.runId, task.selection?.chainId ?? task.taskId);
  // A cadeia carregada precisa conter esta task, e esta task precisa ser a última dela (a decisão encerra a cadeia).
  if (!chain || chain.latestTaskId !== task.taskId || !chain.attempts.some((a) => a.taskId === task.taskId)) return;
  // Mesma proteção do prune: descendentes de um executor Windows podem seguir usando a HOME compartilhada. Só as
  // tentativas desta cadeia; uma que não se lê (sem prova de fim) também guarda a HOME.
  const attempts = chain.attempts.map((a) => { try { return store.findTask(a.taskId); } catch { return null; } });
  if (attempts.some((t) => !t || descendantsUnresolved(t))) return;
  // Mesma raiz da delegação (realpath do toplevel do git): o estado é guardado sob o hash dela, e a mesma pasta por
  // outro caminho (MSIX no Windows, /var no macOS) daria outro hash e nada seria apagado.
  let root = projectRoot;
  try { root = realpathSync(repoRoot(projectRoot) ?? projectRoot); } catch { /* fica o caminho recebido */ }
  try { removeChainStateSafe(chainStatePath(root, chain.chainId, env), root, chain.chainId, env); } catch { /* id inválido: não apaga */ }
}

/** Só o fim do processo principal foi visto (Windows): o fim dos descendentes não está provado. */
const descendantsUnresolved = (t: Task): boolean => !!t.pids.child && !!t.pids.leaderExited && !t.pids.childExited;

/** Classe da cadeia para a limpeza do HOME privado do gemini (a cadeia "catalog" é a descoberta de modelos). */
export function classifyGeminiChain(projectRoot: string, chainId: string): ChainClass {
  if (chainId === "catalog") return "resumable";
  // Registro ilegível no meio da classificação: sem prova, nunca podar.
  try { return classifyChain(new Store(projectRoot), chainId); } catch { return "active"; }
}

function classifyChain(store: Store, chainId: string): ChainClass {
  const tasks = store.listRuns().flatMap((r) => store.listTasks(r))
    .filter((t) => (t.selection?.chainRoot ?? t.selection?.chainId ?? t.taskId) === chainId);
  // Sem task legível, o registro da cadeia ainda pode listar tentativas: sem prova de fim delas, nunca podar.
  // Pelas pastas dos runs, não pelos registros: um run que perdeu o run.json ainda guarda a Chain e as tasks dela.
  // Sem acesso a uma pasta, present lança e a classificação sai "active".
  if (!tasks.length) return store.runIds().some((id) => { const c = store.chainPath(id, chainId); return present(c) || present(c.replace(/\.json$/, ".d")) || present(store.taskDir(id, chainId)); }) ? "active" : "orphan";
  const chain = store.loadChain(tasks[0]!.runId, chainId);
  if (!chain) return "orphan";
  const latest = tasks.find((t) => t.taskId === chain.latestTaskId) ?? null;
  // Dono vivo da cadeia, ou executor vivo enquanto a tentativa roda; marcas de uso são vistas pela própria limpeza.
  if ((chain.owner && isPidAlive(chain.owner.pid)) || (latest && childSignalable(latest.pids) && isPidTreeAlive(latest.pids.child!))) return "active";
  // Só o fim do processo principal (Windows), em qualquer tentativa da cadeia (a HOME é compartilhada): descendentes
  // podem seguir usando a HOME; nunca podar.
  if (tasks.some(descendantsUnresolved)) return "active";
  // Tentativa registrada na cadeia que não se lê: sem prova de que os descendentes dela saíram; nunca podar.
  const readable = new Set(tasks.map((t) => t.taskId));
  if (chain.attempts.some((a) => !readable.has(a.taskId))) return "active";
  // Só a última tentativa decide: uma anterior aplicada não encerra uma cadeia que seguiu (retomada ou retentativa).
  if (latest?.applied || latest?.accepted) return "terminal";
  // Estado persistido da cadeia: blocked e running interrompido (inclui tentativa planned) são retomáveis.
  if (chain.status === "blocked" || chain.status === "running" || latest?.state === "planned") return "resumable";
  return "terminal";
}

const MAX_PATCH_BYTES = 256 * 1024 * 1024;

/** Lê o patch uma vez, de um arquivo comum e com teto: FIFO, link ou arquivo gigante nunca seguram a trava de admissão. */
function readPatch(path: string): Buffer | { error: string } {
  const fail = (error: unknown) => ({ error: `patch ilegível: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}` });
  // A entrada primeiro (no Windows O_NOFOLLOW é 0): link ou junção recusados; o descritor tem de ser ela.
  let entry;
  try { entry = lstatSync(path, { bigint: true }); } catch (error) { return fail(error); }
  if (!entry.isFile()) return { error: "o patch da task não é um arquivo comum" };
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)); } catch (error) { return fail(error); }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== entry.dev || st.ino !== entry.ino) return { error: "o patch da task não é um arquivo comum" };
    if (st.size > BigInt(MAX_PATCH_BYTES)) return { error: `patch de ${st.size} bytes acima do limite de ${MAX_PATCH_BYTES}` };
    const size = Number(st.size), buf = Buffer.alloc(size);
    let off = 0;
    for (let n = 1; off < size && n > 0; off += n) n = readSync(fd, buf, off, size - off, off);
    // leitura curta ou tamanho mudado no meio: o patch foi trocado durante a leitura
    if (off !== size || fstatSync(fd, { bigint: true }).size !== st.size) return { error: "o patch mudou durante a leitura" };
    return buf;
  } catch (error) { return fail(error); }
  finally { closeSync(fd); }
}

/** Cabeçalho de gitlink (modo 160000). Registros separados só por LF (linha de hunk começa com espaço, + ou -). */
export function patchChangesGitlink(patch: Buffer): boolean {
  return /(?:^|\n)(?:index [0-9a-f]+\.\.[0-9a-f]+ 160000|(?:old|new|new file|deleted file) mode 160000)\r?(?=\n|$)/.test(patch.toString("latin1"));
}

/** Estado de um caminho: ausente, pasta, ou o blob do conteúdo (link: o destino) com o modo. */
export type PathState = null | "dir" | { id: string; mode: number; link?: string };
/** Depois do patch: ausente, um blob com modo, ou o mesmo conteúdo com outro modo (só modo). */
export type After = { kind: "absent" } | { kind: "blob"; id: string } | { kind: "same" };
export type Planned = { rel: string; abs: string; before: PathState; after: After; mode: number | null };

/** O que cada bloco do patch (na ordem do --numstat) deixa no caminho. null: forma inesperada. */
export function patchAfter(patch: Buffer, rels: string[]): { after: After; oldId: string | null; mode: number | null }[] | null {
  const blocks = patch.toString("latin1").split(/^(?=diff --git )/m).filter((b) => b.startsWith("diff --git "));
  if (blocks.length !== rels.length) return null;
  return blocks.map((b) => {
    const end = b.search(/^(?:--- |GIT binary patch|Binary files )/m);
    const head = end < 0 ? b : b.slice(0, end);
    const idx = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: (\d+))?$/m.exec(head);
    const zero = (id: string) => /^0+$/.test(id);
    const m = /^(?:new file mode|new mode) (\d+)$/m.exec(head)?.[1] ?? idx?.[3];
    const after: After = /^deleted file mode /m.test(head) ? { kind: "absent" } : idx && !zero(idx[2]!) ? { kind: "blob", id: idx[2]! } : { kind: "same" };
    return { after, oldId: idx && !zero(idx[1]!) ? idx[1]! : null, mode: m ? parseInt(m, 8) : null };
  });
}

/** Estado atual de cada caminho; com write, os conteúdos também entram no banco de objetos (para restaurar depois). */
export function pathStates(root: string, rels: string[], write: boolean): PathState[] | { error: string } {
  const out: PathState[] = [];
  const files: number[] = [];
  for (const rel of rels) {
    const abs = join(root, rel);
    try {
      const st = lstatSync(abs);
      if (st.isDirectory()) { out.push("dir"); continue; }
      if (st.isSymbolicLink()) {
        const link = readlinkSync(abs);
        const h = git(root, ["hash-object", ...(write ? ["-w"] : []), "--no-filters", "--stdin"], 60_000, Buffer.from(link));
        if (!h.ok) return { error: `${rel}: ${h.stderr.trim()}` };
        out.push({ id: h.stdout.trim(), mode: 0o120000, link });
        continue;
      }
      if (!st.isFile()) return { error: `${rel} não é arquivo, link nem pasta` };
      out.push({ id: "", mode: st.mode });
      files.push(out.length - 1);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { error: `${rel}: ${(error as Error).message}` };
      out.push(null);
    }
  }
  if (files.length) {
    const h = git(root, ["hash-object", ...(write ? ["-w"] : []), "--no-filters", "--stdin-paths"], 120_000, Buffer.from(files.map((i) => rels[i]).join("\n") + "\n"));
    const ids = h.stdout.split("\n").filter(Boolean);
    if (!h.ok || ids.length !== files.length) return { error: h.stderr.trim() || "saída inesperada do git hash-object" };
    files.forEach((i, k) => { (out[i] as { id: string }).id = ids[k]!; });
  }
  return out;
}

/** Pastas acima dos caminhos que ainda não são pastas (ausentes ou um arquivo que o patch troca por pasta). */
export function foldersToCreate(root: string, rels: string[]): string[] {
  const isDir = (d: string) => { try { return lstatSync(d).isDirectory(); } catch { return false; } };
  const out = new Set<string>();
  for (const rel of rels) for (let d = dirname(join(root, rel)); d.length > root.length && !isDir(d); d = dirname(d)) out.add(d);
  return [...out];
}

/**
 * Desfaz um git apply que falhou no meio: ele remove os originais antes de recriá-los, então um arquivo que não se
 * substitui (aberto sem compartilhar exclusão no Windows, disco cheio) deixaria os outros apagados. Só volta o que o
 * apply fez (caminho ausente ou com o conteúdo novo do patch); outra mudança no meio fica como está e é relatada.
 */
export function rollbackApply(root: string, plan: Planned[], createdDirs: string[]): { conflicts: string[]; lost: string[] } {
  const conflicts: string[] = [], lost: string[] = [];
  // relido a cada passo (os passos mudam o disco); undefined: não se lê, então não se toca
  const now = (i: number): PathState | undefined => { const r = pathStates(root, [plan[i]!.rel], false); return "error" in r ? undefined : r[0]; };
  // ids do patch de texto vêm abreviados: o prefixo identifica o conteúdo novo
  const isNew = (p: Planned, cur: PathState | undefined) => !!cur && cur !== "dir" && p.after.kind === "blob" && cur.id.startsWith(p.after.id);
  // 1) o que o apply criou onde não havia nada (inclusive arquivo no lugar de uma pasta) sai primeiro
  plan.forEach((p, i) => {
    if (p.before !== null && p.before !== "dir") return;
    const cur = now(i);
    if (cur === null || cur === "dir" || cur === undefined) return;
    if (!isNew(p, cur)) { conflicts.push(p.rel); return; }
    try { rmSync(p.abs); } catch { lost.push(p.rel); }
  });
  // 2) pastas que o apply criou e ficaram vazias (a mais funda primeiro); com conteúdo, ficam
  for (const d of [...createdDirs].sort((a, b) => b.length - a.length)) { try { rmdirSync(d); } catch { /* não vazia ou já removida */ } }
  // 3) os originais
  plan.forEach((p, i) => {
    const b = p.before;
    if (b === null || b === "dir") return;
    const cur = now(i);
    if (cur === undefined) { conflicts.push(p.rel); return; }
    if (cur && cur !== "dir" && cur.id === b.id) {
      // mesmo conteúdo: só o modo pode ter mudado (git guarda só o bit de execução)
      if (!b.link && (cur.mode & 0o111) !== (b.mode & 0o111)) { try { chmodSync(p.abs, b.mode & 0o7777); } catch { lost.push(p.rel); } }
      return;
    }
    if (cur !== null && !isNew(p, cur)) { conflicts.push(p.rel); return; }
    try {
      if (cur !== null) rmSync(p.abs);
      mkdirSync(dirname(p.abs), { recursive: true });
      if (b.link !== undefined) { symlinkSync(b.link, p.abs); return; }
      const fd = openSync(p.abs, "wx", b.mode & 0o7777);
      try {
        const r = spawnSync(gitBin(), ["cat-file", "blob", b.id], { cwd: root, env: gitEnv(), stdio: ["ignore", fd, "pipe"], timeout: 120_000, windowsHide: true });
        if (r.status !== 0) throw new Error(String(r.stderr));
      } finally { closeSync(fd); }
      chmodSync(p.abs, b.mode & 0o7777);
    } catch { lost.push(p.rel); }
  });
  return { conflicts, lost };
}

function applyAdmitted(projectRoot: string, taskId: string, ackDrift: boolean): { ok: boolean; message: string } {
  const store = new Store(projectRoot);
  const task = store.findTask(taskId);
  if (!task) return { ok: false, message: `task não encontrada: ${taskId}` };
  if (task.needs?.includes("computer_use")) return { ok: false, message: "tasks computer_use não produzem patches para aplicar; inspecione a worktree manualmente" };
  if (!task.worktree) return { ok: false, message: "task in-place: as mudanças já estão no working tree; não há patch a aplicar" };
  if (task.state !== "succeeded") return { ok: false, message: `só tasks succeeded podem ser integradas (estado: ${task.state})` };
  if (task.applied) return { ok: true, message: "patch já aplicado anteriormente; nada a fazer" };
  // Só avisa (decisão do dono): o patch fica parado até o cérebro revisar e confirmar com --ack-drift.
  // Inclui tentativas anteriores (retomadas na mesma task ou em tasks novas da cadeia) e marcador pendente: falha fechado.
  // tentativa gemini da cadeia que não se lê (task.json sumido ou corrompido): conferência incompleta, nunca ignorada
  const unreadable: string[] = [];
  const others = store.chainForTask(task).attempts.filter((a) => a.taskId !== task.taskId).flatMap((a) => {
    const t = store.findTask(a.taskId);
    if (!t && a.executor === "gemini") unreadable.push(a.taskId);
    return t ? [t] : [];
  });
  const parts = [task, ...others].flatMap((t) => { const o = driftOutstanding(t); return o ? [{ ...o, where: `${t.taskId}: ${o.sources.join(", ")} em ${join(t.artifactsDir, "task.json")}` }] : []; });
  const d = parts.length || unreadable.length ? { changed: [...new Set(parts.flatMap((x) => x.changed))].sort(), incomplete: unreadable.length > 0 || parts.some((x) => x.incomplete),
    where: [...parts.map((x) => x.where), ...unreadable.map((id) => `${id}: tentativa ilegível`)] } : null;
  if (d && !ackDrift) {
    const what = [d.changed.length ? `${d.changed.length} caminho(s) mudaram fora da worktree durante a tentativa do Gemini (${d.changed.slice(0, 5).join(", ")}${d.changed.length > 5 ? ", …" : ""})` : "", d.incomplete ? "a conferência pós-tarefa ficou incompleta" : ""].filter(Boolean).join("; ");
    return { ok: false, message: `${what}. Evidência: ${d.where.join("; ")}. Depois de revisar, rode duo apply --task-id ${taskId} --ack-drift para aplicar mesmo assim.` };
  }
  const patch = task.verification?.patchPath;
  if (!patch || !existsSync(patch)) return { ok: false, message: "patch da task não encontrado" };
  // O apply sem índice (o índice do usuário fica intacto) ignora o commit de submódulo: recusa o patch inteiro.
  // Lido uma vez: a conferência e os dois git apply usam os mesmos bytes (o arquivo pode ser trocado no meio).
  const patchBytes = readPatch(patch);
  if (!Buffer.isBuffer(patchBytes)) return { ok: false, message: patchBytes.error };
  // Os bytes têm de ser os que a verificação conferiu (tarefa antiga, sem digest, segue como antes).
  const digest = task.verification?.patchSha256;
  // Tarefa de antes do digest: sem como provar que o patch é o verificado, nada é aplicado.
  if (!digest) return { ok: false, message: "a tarefa é de uma versão sem o digest do patch verificado; nada foi aplicado. Rode a tarefa de novo." };
  if (createHash("sha256").update(patchBytes).digest("hex") !== digest) return { ok: false, message: "o patch não é o que a verificação conferiu (digest diferente); nada foi aplicado. Rode a tarefa de novo." };
  // Destino de link conferido na verificação: uma pasta atravessada que virou link no checkout desde então o levaria para fora.
  const linkComps = task.verification?.patchLinkComponents;
  // A gravação da task passa pela redação: um componente alterado por ela (<redacted>, <redacted:env>) não prova nada;
  // registro sem a forma de uma lista de textos também recusa.
  const unproven = (v: unknown) => !Array.isArray(v) || v.some((c) => typeof c !== "string" || c.includes("<redacted"));
  if (linkComps === undefined ? patchTouchesLink(patchBytes) : unproven(linkComps) || !componentsAreReal(projectRoot, linkComps)) {
    return { ok: false, message: "o destino de um link simbólico do patch atravessa uma pasta que não é mais comum no checkout (ou o registro dessa conferência está ausente ou incompleto); nada foi aplicado. Rode a tarefa de novo." };
  }
  if (patchChangesGitlink(patchBytes)) {
    return { ok: false, message: `o patch muda um submódulo (gitlink), que o git apply sem índice ignoraria; nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}` };
  }

  const head = headCommit(projectRoot);
  if (head !== task.base?.head) return { ok: false, message: `base desatualizada: HEAD atual ${head?.slice(0, 12)} ≠ base ${task.base?.head?.slice(0, 12)}. Rejeitado; refaça a tarefa sobre a base atual.` };
  const cfg = loadConfig(projectRoot);
  const scope = validateScope(projectRoot, task.scope, cfg.scope.deny, { allowWholeProject: false });
  if (!scope.ok) return { ok: false, message: `escopo inválido na integração: ${scope.errors.join("; ")}` };
  const hashes = task.base?.hashes ?? {};
  // Caminhos dos bytes que vão ser aplicados, não da lista gravada (redigida, e só um relato do que o patch faz).
  const parsed = patchPaths(projectRoot, patchBytes);
  if ("error" in parsed) return { ok: false, message: `não foi possível ler os caminhos do patch: ${redact(parsed.error)}; nada foi aplicado` };
  const patchFiles = parsed.paths; // crus para política e hashes; redigidos só nas mensagens
  // A política vale na hora do apply: um caminho que saiu do escopo ou passou a ser negado recusa o patch inteiro.
  const unauthorized = patchFiles.filter((rel) => !inScope(rel, scope.entries) || isDenied(rel, cfg.scope.deny) !== null);
  if (unauthorized.length) return { ok: false, message: `o patch mexe em caminhos que a política atual não autoriza (fora do escopo ou negados): ${redact(unauthorized.join(", "))}; nada foi aplicado` };
  const drift = patchFiles.filter((rel) => hashPath(join(projectRoot, rel)) !== (hashes[rel] ?? null));
  if (drift.length) return { ok: false, message: `arquivos do patch mudaram desde a base: ${redact(drift.join(", "))}. Rejeitado para não sobrescrever alterações.` };
  const current = captureState(projectRoot, scope.entries.map((entry) => entry.rel));
  const otherDrift = [...new Set([...Object.keys(hashes), ...Object.keys(current.hashes)])]
    .filter((rel) => inScope(rel, scope.entries) && !patchFiles.includes(rel) && hashPath(join(projectRoot, rel)) !== (hashes[rel] ?? null));
  const warning = otherDrift.length ? ` Aviso: o projeto mudou fora do patch desde o snapshot: ${redact(otherDrift.join(", "))}.` : "";

  // Política explícita nas duas chamadas (a config não é relida entre elas): error/error-all do usuário recusam;
  // o resto vira nowarn, porque fix/strip reescreveriam bytes verificados. Chave ausente sai com código 1.
  const wsConfig = git(projectRoot, ["config", "--get", "apply.whitespace"]);
  if (!wsConfig.ok && wsConfig.code !== 1) return { ok: false, message: `não foi possível ler apply.whitespace: ${redact(wsConfig.stderr.trim())}; nada foi aplicado` };
  const ws = wsConfig.stdout.trim().toLowerCase();
  const wsArgs = [`--whitespace=${ws === "error" || ws === "error-all" ? ws : "nowarn"}`];
  // Como no snapshot: com core.symlinks=false o link rastreado está no disco como arquivo comum, e o apply sem índice
  // daria "wrong type"; fileMode=false faz o arquivo assumir o modo antigo do patch (o conteúdo continua conferido).
  const symlinks = git(projectRoot, ["config", "--bool", "--get", "core.symlinks"]);
  if (!symlinks.ok && symlinks.code !== 1) return { ok: false, message: `não foi possível ler core.symlinks: ${redact(symlinks.stderr.trim())}; nada foi aplicado` };
  const modeArgs = symlinks.stdout.trim() === "false" ? ["-c", "core.fileMode=false"] : [];
  const check = git(projectRoot, [...modeArgs, "apply", "--check", ...wsArgs, "-"], 60_000, patchBytes);
  if (!check.ok) return { ok: false, message: `git apply --check falhou: ${check.stderr.slice(0, 400)}` };
  // Estado anterior de cada caminho no banco de objetos do repositório (fica fora dos artefatos da task, sem cópia extra).
  const sides = patchAfter(patchBytes, patchFiles);
  const before = pathStates(projectRoot, patchFiles, true);
  if ("error" in before) return { ok: false, message: `não foi possível guardar o estado anterior dos arquivos do patch: ${redact(before.error)}; nada foi aplicado` };
  if (!sides) return { ok: false, message: "não foi possível ler os blocos do patch (forma inesperada); nada foi aplicado" };
  const plan: Planned[] = patchFiles.map((rel, i) => ({ rel, abs: join(projectRoot, rel), before: before[i]!, after: sides[i]!.after, mode: sides[i]!.mode }));
  // O lado antigo do patch tem de ser o disco de agora (o hash da base já conferiu; isto amarra cada bloco ao seu caminho).
  const matchesOld = (p: Planned, oldId: string | null) => {
    const cur = p.before && p.before !== "dir" ? p.before.id : null;
    return oldId === null ? cur === null || p.after.kind === "same" : !!cur && cur.startsWith(oldId);
  };
  if (plan.some((p, i) => !matchesOld(p, sides[i]!.oldId))) {
    return { ok: false, message: "o lado antigo do patch não é o conteúdo atual do checkout; nada foi aplicado" };
  }
  const createdDirs = foldersToCreate(projectRoot, patchFiles);
  const applied = git(projectRoot, [...modeArgs, "apply", ...wsArgs, "-"], 60_000, patchBytes);
  if (!applied.ok) {
    const back = rollbackApply(projectRoot, plan, createdDirs);
    const id = (rel: string) => { const b = plan.find((p) => p.rel === rel)?.before; return b && b !== "dir" ? ` (anterior: git cat-file -p ${b.id})` : ""; };
    const state = [
      back.conflicts.length ? ` Mudaram durante o apply e ficaram como estão: ${back.conflicts.map((r) => redact(r) + id(r)).join(", ")}.` : "",
      back.lost.length ? ` Não voltaram ao estado anterior: ${back.lost.map((r) => redact(r) + id(r)).join(", ")}.` : "",
    ].join("") || " Os arquivos do patch voltaram ao estado anterior.";
    return { ok: false, message: `git apply falhou: ${applied.stderr.slice(0, 400)}${state}` };
  }
  task.applied = true;
  task.appliedAt = new Date().toISOString();
  store.saveTask(task);
  const run = store.loadRun(task.runId);
  if (run) {
    store.updateRun(run.runId, (fresh) => { fresh.decisions.push({ at: new Date().toISOString(), taskId, kind: "note", text: "patch do worktree aplicado ao working tree" }); });
  }
  store.telemetry({ event: "task_applied", runId: task.runId, taskId });
  return {
    ok: true,
    message: `patch aplicado ao working tree (sem commit). O worktree descartável continua em ${task.worktree}; remova com: git worktree remove "${task.worktree}"${warning}`,
  };
}

export function acceptTask(projectRoot: string, taskId: string, accepted: boolean, note: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; message: string } {
  const store = new Store(projectRoot);
  const task = store.findTask(taskId);
  if (!task) return { ok: false, message: `task não encontrada: ${taskId}` };
  if (!isTerminal(task.state)) return { ok: false, message: `task ainda não terminou (estado: ${task.state})` };
  if (accepted && task.state !== "succeeded") return { ok: false, message: "só tasks succeeded podem ser aceitas; registre --reject com a justificativa" };
  task.accepted = { at: new Date().toISOString(), accepted, note };
  store.saveTask(task);
  dropGeminiState(projectRoot, taskId, env);
  const run = store.loadRun(task.runId);
  if (run) {
    store.updateRun(run.runId, (fresh) => { fresh.decisions.push({ at: task.accepted!.at, taskId, kind: accepted ? "accepted" : "rejected", text: note || (accepted ? "aceito" : "rejeitado") }); });
  }
  store.telemetry({ event: accepted ? "task_accepted" : "task_rejected", runId: task.runId, taskId });
  return { ok: true, message: `${taskId} ${accepted ? "aceita" : "rejeitada"}` };
}
