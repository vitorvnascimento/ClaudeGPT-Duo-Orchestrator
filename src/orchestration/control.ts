// Comandos de controle determinísticos: cancelamento, integração de worktree, decisões e detecção de interrupção.
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, copyFileSync, fchmodSync, fchownSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { chainStatePath, removeChainStateSafe, type ChainClass } from "../state/gemini-state.js";
import { isPidAlive, isPidTreeAlive, killPidTree, runQuick } from "../adapters/process.js";
import { loadConfig } from "../config.js";
import { captureState, componentsAreReal, git, gitBin, gitEnv, gitFilterHit, patchTouchesLink, widens, regroups, newGids, objectAccess, objectExposes, reachableRead, hashPath, headCommit, nestedRoots, patchPaths, repoRoot } from "../git.js";
import { redact } from "../redact.js";
import { inScope, isDenied, validateScope } from "../permissions/scope.js";
import { TRANSITIONS, canTransition, isTerminal, transition } from "../state/machine.js";
import { recoverSlotsLocked, withAdmission } from "../state/slots.js";
import { present, removeWithRetry, Store } from "../state/store.js";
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

/** Estado de um caminho: ausente, pasta, ou o blob dos bytes crus (link: o destino) com o modo. */
export type PathState = null | "dir" | { id: string; mode: number; link?: Buffer; uid?: number; gid?: number };
export type Planned = { rel: string; abs: string; before: PathState; dirModes?: Map<string, DirMeta> };
/** Acesso de uma pasta: modo, dono e grupo (o grupo de uma pasta recriada vem da pasta acima, não da original). */
export type DirMeta = { mode: number; uid: number; gid: number };

/**
 * Estado atual de cada caminho, pelos bytes crus (sem conversão de fim de linha ou filtro); com write, o conteúdo
 * também entra no banco de objetos do repositório, de onde o rollback o restaura sem cópia extra.
 */
export function pathStates(root: string, rels: string[], write: boolean, refuse?: (mode: number) => boolean): PathState[] | { error: string; refused?: string[] } {
  const out: PathState[] = [];
  const files: number[] = [];
  const refused: string[] = [];
  for (const rel of rels) {
    const abs = join(root, rel);
    // Pasta acima que é link (ou junção) levaria a leitura, e a restauração, para fora da raiz.
    const up = parents(root, rel);
    if (up === "link") return { error: `${rel}: uma pasta acima é link` };
    if (typeof up === "object") return up;
    if (up === "absent") { out.push(null); continue; }
    try {
      const st = lstatSync(abs);
      if (st.isDirectory()) { out.push("dir"); continue; }
      if (st.isSymbolicLink()) {
        const link = readlinkSync(abs, { encoding: "buffer" }); // bytes: um destino fora do UTF-8 volta igual
        const h = git(root, ["hash-object", ...(write ? ["-w"] : []), "--no-filters", "--stdin"], 60_000, link);
        if (!h.ok) return { error: `${rel}: ${h.stderr.trim()}` };
        out.push({ id: h.stdout.trim(), mode: 0o120000, link });
        continue;
      }
      if (!st.isFile()) return { error: `${rel} não é arquivo, link nem pasta` };
      // outro nome do mesmo arquivo: o rollback devolveria uma cópia independente, não o link
      if (write && st.nlink > 1) return { error: `${rel}: arquivo com mais de um link (hard link)` };
      // a mesma observação que decide a recusa impede o backup: nada vai para o banco de objetos
      if (refuse?.(st.mode & 0o7777)) refused.push(rel);
      out.push({ id: "", mode: st.mode, ...(process.platform !== "win32" ? { uid: st.uid, gid: st.gid } : {}) });
      files.push(out.length - 1);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { error: `${rel}: ${(error as Error).message}` };
      out.push(null);
    }
  }
  if (refused.length) return { error: "recusado", refused };
  // Caminhos como argumentos (nunca uma linha por caminho: nome com quebra de linha ou aspas seria outro arquivo), em lotes.
  for (let k = 0; k < files.length;) {
    const batch: number[] = [];
    for (let size = 0; k < files.length && (!batch.length || size + rels[files[k]!]!.length < 16_000); k++) { batch.push(files[k]!); size += rels[files[k]!]!.length + 1; }
    // sem os desligamentos de hook do git() (hash-object --no-filters não roda hook nem filtro): o lote cabe no limite do Windows
    const h = runQuick(gitBin(), ["hash-object", ...(write ? ["-w"] : []), "--no-filters", "--", ...batch.map((i) => rels[i]!)], { cwd: root, env: gitEnv(), timeoutMs: 120_000 });
    const ids = h.stdout.split("\n").filter(Boolean);
    if (!h.ok || ids.length !== batch.length) return { error: h.stderr.trim() || "saída inesperada do git hash-object" };
    batch.forEach((i, j) => { (out[i] as { id: string }).id = ids[j]!; });
  }
  return out;
}

/** Mesmo estado: conteúdo, tipo e todos os bits de permissão (um arquivo privado que ficou legível por outros conta). */
function samePath(x: PathState, b: PathState): boolean {
  if (x === null || x === "dir" || b === null || b === "dir") return x === b;
  if (x.id !== b.id || (x.link === undefined) !== (b.link === undefined)) return false;
  // dono e grupo também (POSIX): outro grupo com o mesmo modo é outro acesso
  return x.link && b.link ? x.link.equals(b.link) : (x.mode & 0o7777) === (b.mode & 0o7777) && x.uid === b.uid && x.gid === b.gid;
}

/** Pastas acima de `rel`: todas reais, alguma ausente ou arquivo (o caminho não existe), ou alguma é link. */
function parents(root: string, rel: string): "ok" | "absent" | "link" | { error: string } {
  let cur = root;
  for (const seg of rel.split("/").slice(0, -1)) {
    cur = join(cur, seg);
    try { const st = lstatSync(cur); if (st.isSymbolicLink()) return "link"; if (!st.isDirectory()) return "absent"; }
    catch (error) {
      // só a ausência confirmada; sem acesso, não se sabe o que há ali
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "absent";
      return { error: `${rel}: ${(error as Error).message}` };
    }
  }
  return "ok";
}

/** Pastas de `rel` até a raiz: cria as que faltam; null se alguma é link (ou junção) ou não é pasta. */
function realParent(root: string, rel: string, modes: Map<string, DirMeta> = new Map()): string | null {
  const posix = process.platform !== "win32";
  let cur = root, sub = "";
  for (const seg of rel.split("/").slice(0, -1)) {
    cur = join(cur, seg); sub = sub ? `${sub}/${seg}` : seg;
    const want = modes.get(sub);
    try {
      const st = lstatSync(cur);
      if (!st.isDirectory()) return null;
      // pasta que o git já recriou com outro acesso: o arquivo não volta para dentro dela (relatado)
      if (posix && want && ((st.mode & 0o7777) !== (want.mode & 0o7777) || st.uid !== want.uid || st.gid !== want.gid)) return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      // fechada primeiro; o modo anterior vai pelo descritor, sem seguir um link que tenha tomado o lugar
      try {
        mkdirSync(cur, { mode: 0o700 });
        if (posix) {
          const fd = openSync(cur, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            // dono e grupo antes de abrir o modo; sem poder devolvê-los, a pasta fica fechada e o arquivo não volta
            const f = fstatSync(fd);
            if (want && (f.uid !== want.uid || f.gid !== want.gid)) fchownSync(fd, want.uid, want.gid);
            fchmodSync(fd, (want?.mode ?? 0o700) & 0o7777);
          } finally { closeSync(fd); }
        }
      } catch { return null; }
    }
  }
  return cur;
}

/** Modo de cada pasta acima dos caminhos, para recriar com o mesmo acesso a pasta que o git apaga ao esvaziar. */
export function parentModes(root: string, rels: string[]): Map<string, DirMeta> {
  const out = new Map<string, DirMeta>();
  for (const rel of rels) {
    const segs = rel.split("/").slice(0, -1);
    for (let i = 1; i <= segs.length; i++) {
      const sub = segs.slice(0, i).join("/");
      if (out.has(sub)) continue;
      try { const st = lstatSync(join(root, sub)); if (st.isDirectory()) out.set(sub, { mode: st.mode, uid: st.uid, gid: st.gid }); } catch { break; }
    }
  }
  return out;
}

function publishBlob(tmp: string, abs: string): boolean {
  try { linkSync(tmp, abs); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (process.platform !== "win32") throw error;
    // Sem hard link no volume: a cópia exclusiva nunca substitui um arquivo que apareceu no caminho.
    try { copyFileSync(tmp, abs, constants.COPYFILE_EXCL); }
    catch (copyError) { if ((copyError as NodeJS.ErrnoException).code === "EEXIST") return false; throw copyError; }
  }
  return true;
}

/**
 * Depois de um git apply que falhou no meio. Ele remove os originais antes de recriá-los, então um arquivo que não se
 * substitui (aberto sem compartilhar exclusão no Windows, disco cheio) deixaria os outros apagados. Só volta o que
 * sumiu: nada é apagado nem sobrescrito. O que ficou diferente do anterior (conteúdo novo do patch, mudança no meio,
 * modo, tipo, ilegível) é relatado com o id do conteúdo anterior.
 */
export function rollbackApply(root: string, plan: Planned[]): { restored: string[]; changed: string[]; lost: string[]; leftovers?: string[] } {
  const restored: string[] = [], changed: string[] = [], lost: string[] = [], leftovers: string[] = [];
  // pastas por último: os arquivos devolvidos antes podem recriá-las
  for (const p of [...plan.filter((x) => x.before !== "dir"), ...plan.filter((x) => x.before === "dir")]) {
    const now = pathStates(root, [p.rel], false);
    const cur = "error" in now ? undefined : now[0];
    const b = p.before;
    // todos os bits de permissão: um arquivo privado que ficou legível por outros é relatado
    if (cur !== undefined && samePath(cur, b)) continue;
    if (cur !== null || b === null || b === "dir") { changed.push(p.rel); continue; }
    try {
      const dir = realParent(root, p.rel, p.dirModes);
      if (dir === null) { lost.push(p.rel); continue; }
      const abs = join(dir, basename(p.abs));
      if (b.link !== undefined) symlinkSync(b.link, abs);
      else {
        // O nome final só aparece depois de o blob, o dono e o modo estarem prontos.
        const tmp = join(dir, `.duo-rollback-${randomUUID()}`);
        const fd = openSync(tmp, "wx", 0o600);
        let published: boolean;
        try {
          try {
            // Sem refs/replace: o id é dos bytes guardados, não de um substituto.
            const r = spawnSync(gitBin(), ["--no-replace-objects", "cat-file", "blob", b.id], { cwd: root, env: gitEnv(), stdio: ["ignore", fd, "pipe"], timeout: 120_000, windowsHide: true });
            if (r.status !== 0) throw new Error(String(r.stderr));
            if (b.uid !== undefined && b.gid !== undefined) {
              const f = fstatSync(fd);
              if (f.uid !== b.uid || f.gid !== b.gid) fchownSync(fd, b.uid, b.gid);
            }
            fchmodSync(fd, b.mode & 0o7777);
          } finally { closeSync(fd); }
          published = publishBlob(tmp, abs);
        } finally {
          // Não muda o que voltou, mas o temporário é outro nome do mesmo arquivo: relatado para o dono apagar.
          try { removeWithRetry(tmp); } catch { leftovers.push(p.rel.slice(0, p.rel.lastIndexOf("/") + 1) + basename(tmp)); }
        }
        if (!published) { changed.push(p.rel); continue; }
      }
      restored.push(p.rel);
    } catch { lost.push(p.rel); }
  }
  return leftovers.length ? { restored, changed, lost, leftovers } : { restored, changed, lost };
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
  const nestedRefusal = () => {
    const nested = nestedRoots(projectRoot, patchFiles);
    return nested.length ? { ok: false, message: `o patch entra em repositório aninhado: ${redact(nested.join(", "))}; nada foi aplicado` } : null;
  };
  const nested = nestedRefusal();
  if (nested) return nested;
  const driftOf = () => patchFiles.filter((rel) => hashPath(join(projectRoot, rel)) !== (hashes[rel] ?? null));
  const drift = driftOf();
  if (drift.length) return { ok: false, message: `arquivos do patch mudaram desde a base: ${redact(drift.join(", "))}. Rejeitado para não sobrescrever alterações.` };
  // Arquivo com filtro (git-crypt etc.) está em claro no checkout: o backup gravaria esse texto no banco de objetos.
  // A verificação só confere os que ficam (uma exclusão passa), então todo caminho do patch é conferido aqui.
  // Todas as fontes de regra: disco, índice vivo (--cached), HEAD e o snapshot da delegação. Conflito fora do patch não
  // impede; um .gitattributes em conflito o git não lê do índice, então ele recusa.
  const filterHit = gitFilterHit(projectRoot, patchFiles) ?? gitFilterHit(projectRoot, patchFiles, false, undefined, true)
      ?? [head, task.base?.snapshot].filter((t, i, a) => !!t && a.indexOf(t) === i)
        .reduce<ReturnType<typeof gitFilterHit>>((hit, tree) => hit ?? gitFilterHit(projectRoot, patchFiles, false, tree!), null);
  if (filterHit) return { ok: false, message: "error" in filterHit ? `não foi possível conferir os filtros do git dos arquivos do patch: ${redact(filterHit.error)}; nada foi aplicado` : `o patch mexe num arquivo com filtro do git (filter=${filterHit.filter}): ${redact(filterHit.path)}; nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}` };
  // O git recriaria um arquivo do patch mais aberto que o atual? Antes de gravar qualquer blob, e de novo na mesma
  // leitura do backup, antes do hash-object -w (um chmod no meio não passa nem deixa blob).
  const mask = process.platform === "win32" ? null : (() => { const m = process.umask(0o022); process.umask(m); return m; })();
  const refusal = (hit: string[]) => `o git apply recriaria ${redact(hit.join(", "))} com acesso além do de agora (umask ${mask!.toString(8).padStart(3, "0")}); nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}`;
  const existing = patchFiles.flatMap((rel) => {
    try { const st = lstatSync(join(projectRoot, rel)); return st.isFile() ? [{ rel, mode: st.mode & 0o7777, gid: st.gid }] : []; }
    catch { return []; }
  });
  const early = mask === null ? [] : modeWidening(existing, mask);
  if (early.length) return { ok: false, message: refusal(early) };
  if (mask !== null) {
    // Uma exclusão ou renomeação pode esvaziar uma pasta, que o git remove e recria com 0777 menos o umask, sem bit
    // especial e com o grupo que a pasta de cima dá. Sem prever se esvazia (caixa, Unicode, subpastas): toda pasta
    // acima de um caminho do patch tem de voltar igual, ou recusa.
    const dirs = parentModes(projectRoot, patchFiles);
    const top = lstatSync(projectRoot);
    const above = (rel: string) => dirs.get(rel.split("/").slice(0, -1).join("/")) ?? top;
    const back = (sub: string) => (0o777 & ~mask) | (process.platform === "linux" ? above(sub).mode & 0o2000 : 0);
    const odd = [...dirs].filter(([sub, d]) => (d.mode & 0o7777) !== back(sub) || newGids(above(sub)).some((g) => g !== d.gid)).map(([sub]) => sub);
    if (odd.length) return { ok: false, message: `o git apply pode remover e recriar a pasta ${redact(odd.join(", "))} diferente de agora (modo, bit especial ou grupo; umask ${mask.toString(8).padStart(3, "0")}); nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}` };
    const moved = existing.filter((f) => regroups(f, above(f.rel), mask)).map((f) => f.rel);
    if (moved.length) return { ok: false, message: `o git apply recriaria ${redact(moved.join(", "))} com outro grupo, que passaria a ler o arquivo; nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}` };
    // O backup guarda o conteúdo de agora no banco de objetos antes do apply.
    const access = objectAccess(projectRoot, mask);
    if ("error" in access) return { ok: false, message: `não foi possível conferir o banco de objetos: ${redact(access.error)}; nada foi aplicado` };
    // o backup guarda também o texto de um link do patch
    const links = patchFiles.flatMap((rel) => { try { const st = lstatSync(join(projectRoot, rel)); return st.isSymbolicLink() ? [{ rel, mode: 0o644, gid: st.gid }] : []; } catch { return []; } });
    const exposed = [...existing, ...links].filter((f) => objectExposes({ read: reachableRead(projectRoot, f.rel, f, access.outside), gid: f.gid }, access)).map((f) => f.rel);
    if (exposed.length) return { ok: false, message: `o backup no banco de objetos do git deixaria ${redact(exposed.join(", "))} legível além do arquivo de agora (umask ou core.sharedRepository); nada foi aplicado. Integre à mão a partir da worktree: ${task.worktree}` };
  }
  // Estado anterior de cada caminho no banco de objetos do repositório (fica fora dos artefatos da task, sem cópia extra).
  // Só depois da conferência (um conteúdo local que mudou não vai para lá), que se repete para valer também para o guardado.
  const before = pathStates(projectRoot, patchFiles, true, mask === null ? undefined : (mode) => widens(mode, mask));
  if ("error" in before && before.refused) return { ok: false, message: refusal(before.refused) };
  if ("error" in before) return { ok: false, message: `não foi possível guardar o estado anterior dos arquivos do patch: ${redact(before.error)}; nada foi aplicado` };
  const dirModes = parentModes(projectRoot, patchFiles);
  const plan: Planned[] = patchFiles.map((rel, i) => ({ rel, abs: join(projectRoot, rel), before: before[i]!, dirModes }));
  const late = driftOf();
  if (late.length) return { ok: false, message: `arquivos do patch mudaram desde a base: ${redact(late.join(", "))}. Rejeitado para não sobrescrever alterações.` };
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
  // Logo antes de escrever: o guardado tem de ser o disco de agora (senão o rollback devolveria um conteúdo velho).
  const again = pathStates(projectRoot, patchFiles, false);
  const moved = "error" in again ? patchFiles : plan.filter((p, i) => !samePath(again[i]!, p.before)).map((p) => p.rel);
  if (moved.length) return { ok: false, message: `arquivos do patch mudaram durante a integração: ${redact(moved.join(", "))}; nada foi aplicado` };
  // Rollback e relato do que ficou, com o id guardado de cada caminho que não voltou (conteúdo local não commitado).
  const recover = () => {
    const back = rollbackApply(projectRoot, plan);
    const id = (rel: string) => { const b = plan.find((p) => p.rel === rel)?.before; return b && b !== "dir" ? ` (anterior: git --no-replace-objects cat-file -p ${b.id})` : ""; };
    const list = (rels: string[]) => rels.map((r) => redact(r) + id(r)).join(", ");
    return [
      back.restored.length ? ` Voltaram ao estado anterior: ${redact(back.restored.join(", "))}.` : "",
      back.changed.length ? ` Ficaram diferentes do estado anterior (conteúdo novo do patch ou mudança no meio; nada foi sobrescrito): ${list(back.changed)}.` : "",
      back.lost.length ? ` Não voltaram: ${list(back.lost)}.` : "",
      back.leftovers?.length ? ` Temporários do rollback que não puderam ser apagados (apague-os): ${list(back.leftovers)}.` : "",
    ].join("") || " Os arquivos do patch ficaram como estavam.";
  };
  // Outro checkout pode ter surgido enquanto o backup e o --check rodavam.
  const lateNested = nestedRefusal();
  if (lateNested) return lateNested;
  const applied = git(projectRoot, [...modeArgs, "apply", ...wsArgs, "-"], 60_000, patchBytes);
  if (!applied.ok) return { ok: false, message: `git apply falhou: ${applied.stderr.slice(0, 400)}${recover()}` };
  // Saída 0 não prova o apply inteiro: o git só avisa quando não consegue apagar um arquivo (aberto no Windows, imutável).
  // O patch ao contrário tem de caber no disco de agora; senão a integração ficou pela metade.
  // Só leitura: a política de espaço em branco vale para o que entra, não para o patch ao contrário (uma limpeza viraria erro).
  const whole = git(projectRoot, [...modeArgs, "apply", "-R", "--check", "--whitespace=nowarn", "-"], 60_000, patchBytes);
  if (!whole.ok) return { ok: false, message: `o git apply terminou sem aplicar o patch inteiro (${redact(whole.stderr.slice(0, 400))}); nada foi marcado como aplicado.${recover()}` };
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

/** POSIX: o git recria o arquivo editado com 0666 (0777 se executável) menos o umask; um 0600 viraria 0644. Lista os
 * arquivos do patch que ficariam com acesso além do atual. Exclusão conta igual (sem ler a saída do git: nome com
 * quebra de linha ou troca de tipo no mesmo caminho não confundem a decisão). */
export function modeWidening(files: { rel: string; mode: number }[], mask: number): string[] {
  return files.filter(({ mode }) => widens(mode, mask)).map(({ rel }) => rel);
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
