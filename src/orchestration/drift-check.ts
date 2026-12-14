// Conferência pós-tarefa do Gemini no Windows ligada à delegação, ao cancelamento e à recuperação.
// Decisão do dono (2026-11-23, "Só avisa"): reporta, não falha a tarefa, não reverte nada; o apply pede --ack-drift.
// Falha fechado: task.drift nasce "pending" antes do spawn e só vira "complete" com o fim do executor confirmado.
import { existsSync, lstatSync, opendirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isPidAlive, isPidTreeAlive } from "../adapters/process.js";
import { duoDir } from "../paths.js";
import { agyConfigAbove, geminiStateRoot } from "../state/gemini-state.js";
import { withFileLock, writeJsonAtomic, type Store } from "../state/store.js";
import type { Task, TaskDrift } from "../state/types.js";
import { compareDrift, redirectedAncestor, takeDriftSnapshot, type DriftApply, type DriftSnapshot } from "./drift.js";

export const DRIFT_MARKER = "drift-pending.json";
export const DRIFT_INCOMPLETE = "post-run check incomplete";
const DRIFT_ERRORS_KEPT = 20;
const DRIFT_PREFIX = "checkout drift during the Gemini attempt";
/** siblingErrors: a lista de worktrees irmãs falhou no retrato "antes"; irmãs achadas depois não são comparáveis */
export type DriftMarker = { attemptId: string; state: "pending"; startedAt: string; checkouts: string[]; siblingErrors: boolean; configRoots: string[]; before: DriftSnapshot };

// Mesmos nomes e profundidade lógica de tracePolicy no fixture probe-win/lib.mjs.
const F5_DOT = /^\.(gemini|codeium|antigravity|windsurf)/i;
const F5_APP = /antigravity|gemini|codeium|windsurf/i;
const errCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(errCode(error));
// Alias de execução (APPEXECLINK) em %LOCALAPPDATA%\Microsoft\WindowsApps: o stat dá EACCES/EPERM e não há pasta
// atrás dele. Só ali; acesso negado em qualquer outro link deixa a busca incompleta.
const denied = (error: unknown) => ["EACCES", "EPERM"].includes(errCode(error));
const EXEC_ALIAS_REL = /^Microsoft[\\/]WindowsApps[\\/].*\.exe$/i;
// Temp do usuário e o Temp virtualizado de cada pacote MSIX, relativos ao LOCALAPPDATA: nenhum agente lê config dali, e
// cada projeto ou sobra de execução com "gemini" no nome viraria raiz (centenas, e minutos por varredura).
// Estado do duo (o real ou o de um pacote MSIX): fora da busca ampla, coberto só pela conferência estreita das cadeias.
const STATE_REL = /^(?:Packages[\\/][^\\/]+[\\/]LocalCache[\\/]Local[\\/])?duo[\\/]gemini-state(?:[\\/]|$)/i;
// Destinos (relativos ao Local) das junções de compatibilidade do perfil: pastas do próprio Windows, sem config de
// agente, mais fundas do que a busca alcança. Casa pelo destino porque o nome da junção é traduzido (History vira
// Histórico no Windows em português).
const COMPAT_TARGETS = new Set(["microsoft\\windows\\history", "microsoft\\windows\\inetcache"]);
/** Teto de pastas (projetos + cadeias) listadas na conferência estreita, somando todas as raízes de estado. */
export const CHAIN_SCAN_LIMIT = 2000;
const TEMP_REL = /^(?:Packages[\\/][^\\/]+[\\/]LocalCache[\\/]Local[\\/])?Temp(?:[\\/]|$)/i;
const emptyDrift = (attemptId: string, status: TaskDrift["status"], incomplete: boolean, why?: string): TaskDrift =>
  ({ attemptId, status, changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete, ...(why ? { errors: [why] } : {}) });

/** PID do executor nunca registrado (a ponte caiu antes do onSpawn): pode estar vivo. */
// leaderExited (Windows): o principal saiu e os descendentes não têm como ser vistos; o fim da árvore fica desconhecido.
export const executorMaybeAlive = (child: number | null, exited = false, leaderExited = false) => !exited && (child === null || leaderExited || isPidTreeAlive(child));

/** Entradas lidas na busca de raízes de config (antes e depois de cada tentativa). Esgotar = busca incompleta. */
export const CONFIG_SCAN_BUDGET = 1_000_000;
/** Níveis abaixo de cada base de AppData (e do AppData virtualizado de cada pacote MSIX) em que um nome de agente vira
 * raiz: cobre <App>, <Fornecedor>\<App> e <App>\User\globalStorage\<extensão>. Mais fundo não é olhado e não é erro
 * (decisão de escopo de 04/12/2026: a busca em qualquer nível levava 89 s e achava centenas de pastas alheias). */
export const CONFIG_SCAN_LEVELS = 4;

/**
 * Raízes de config reais do agy (F5), do ambiente original (antes do perfil privado): %USERPROFILE%\.gemini, as
 * pastas-ponto do perfil e os nomes de agente em qualquer nível de AppData, até os limites da descoberta.
 */
export function geminiConfigRoots(env: NodeJS.ProcessEnv, own: string[] = [], budget = CONFIG_SCAN_BUDGET): { roots: string[]; errors: string[]; links: Record<string, string>; states: string[] } {
  const roots = new Set<string>(), errors: string[] = [], states = new Set<string>();
  const links: Record<string, string> = Object.create(null) as Record<string, string>;
  // O MSIX pode dar dois caminhos à mesma pasta. Só as pastas próprias ficam de fora, por identidade.
  const id = (p: string) => { const st = lstatSync(p, { bigint: true }); return st.ino ? `${st.dev}:${st.ino}` : resolve(p); };
  const allowed = new Set<string>(), parents = new Set<string>();
  const ownNames = new Set(own.map(p => basename(p).toLowerCase()));
  for (const path of own) {
    try {
      allowed.add(id(path));
      for (let p = dirname(path);; p = dirname(p)) {
        const parent = id(p);
        if (parents.has(parent)) break;
        parents.add(parent);
      }
    } catch (e) { if (!missing(e)) errors.push(`${path}: ${errCode(e)}`); }
  }
  let remaining = budget;
  // Bases de AppData percorridas por inteiro (sem limite de profundidade), pelo caminho real. Uma junção para dentro de
  // uma delas (as de compatibilidade que o Windows cria em todo perfil: Application Data, History, Temporary Internet
  // Files) não esconde nada: o destino é conferido pela própria base; se o orçamento acabar antes, a busca acusa. O
  // destino aceito vai para `links`: trocá-lo entre os retratos muda a config vista pelo caminho e aparece no drift.
  // Sem conversão de caixa: o realpath nativo devolve a grafia do disco, e uma pasta NTFS sensível à caixa pode ter
  // irmãs que só diferem na caixa.
  const bases: string[] = [], basePairs: [string, string][] = [];
  // LocalCache de pacote seguido (junção aceita): as raízes achadas por ele vão para o retrato pelo caminho físico,
  // que o retrato lê sem atravessar a junção (o destino trocado aparece por `links`).
  const followedTo: [string, string][] = [];
  const under = (r: string, b: string) => r === b || r.startsWith(b.endsWith(sep) ? b : b + sep);
  // pastas próprias (HOME privado, worktree) ficam fora da busca: uma junção para dentro delas não é coberta
  const ownReal = own.flatMap(p => { try { return [realpathSync.native(p)]; } catch { return []; } });
  let localReal: string | null = null;
  try { if (env.LOCALAPPDATA) localReal = realpathSync.native(env.LOCALAPPDATA); } catch { /* a busca da base acusa */ }
  const isTemp = (p: string, base: string | null | undefined) => !!base && TEMP_REL.test(relative(base, p));
  // Identificação positiva: nome .exe em WindowsApps e destino lido do reparse point (o libuv lê o APPEXECLINK) também .exe.
  const isExecAlias = (p: string) => {
    if (!env.LOCALAPPDATA || !EXEC_ALIAS_REL.test(relative(env.LOCALAPPDATA, p))) return false;
    try { return /\.exe$/i.test(readlinkSync(p)); } catch { return false; }
  };
  const insideBase = (path: string, linkLevel: number | undefined) => {
    try {
      const r = realpathSync.native(path);
      // pastas fora da busca (próprias, Temp): uma junção para dentro delas não é coberta
      // junção para dentro de um estado do duo: a busca não desce ali, e as cadeias só têm três arquivos conferidos
      if (!bases.some(b => under(r, b)) || ownReal.some(o => under(r, o)) || isTemp(r, localReal) || (!!localReal && STATE_REL.test(relative(localReal, r)))) return false;
      if (linkLevel === undefined) return false;
      const key = join(realpathSync.native(dirname(path)), basename(path));
      // A busca para em CONFIG_SCAN_LEVELS: o destino só está coberto se alguma base o alcança pelo caminho físico pelo
      // menos tão raso quanto pela junção (o que aparece n níveis abaixo da junção está n níveis abaixo do destino).
      // Exceção exata: as junções de compatibilidade do perfil (par nome/destino conhecido no Local).
      if (isCompat(path, r) || basePairs.some(([b, real]) => { const l = reach(b, real, r); return l !== undefined && l <= linkLevel; })) { links[key] = r; return true; }
      // Ainda pode estar dentro de uma raiz lida por inteiro: decidido no fim, com as raízes conhecidas.
      deferred.push([path, key, r]);
      return true;
    } catch { return false; }
  };
  // Nível em que a busca alcança `r` pela base, conferindo cada ancestral (um pai que a busca não percorre esconde o resto).
  const reach = (base: string, real: string, r: string): number | undefined => {
    if (r === real) return 0;
    if (!under(r, real)) return undefined;
    const parts = relative(real, r).split(/[\\/]/);
    for (let i = 1; i < parts.length; i++) if (!place(base, join(base, ...parts.slice(0, i))).descend) return undefined;
    const at = place(base, join(base, ...parts));
    return at.descend ? at.level : undefined;
  };
  const isCompat = (path: string, r: string) => {
    if (!env.LOCALAPPDATA || !localReal) return false;
    // só uma junção direto no Local, como as do Windows
    const rel = relative(env.LOCALAPPDATA, path);
    return !!rel && !/[\\/]/.test(rel) && COMPAT_TARGETS.has(relative(localReal, r).toLowerCase().replace(/\//g, "\\"));
  };
  const deferred: [string, string, string][] = [];
  type Pending = { path: string; protectedPath: boolean; base: string; followed?: boolean };
  // Onde a entrada fica em relação à base: se o nome conta (match), se a busca desce nela e se é o LocalCache de um
  // pacote MSIX trocado por junção (seguido, com o destino gravado em `links`).
  const place = (base: string, path: string): { match: boolean; descend: boolean; follow?: boolean; state?: boolean; level?: number } => {
    const parts = relative(base, path).split(/[\\/]/);
    let level = parts.length;
    // Estado privado do duo (duo\gemini-state) sob um Local, o real ou o de um pacote MSIX (que pode ser outra pasta
    // física, de um duo lançado pelo app empacotado): HOMEs do agy, fora da busca.
    const local = base === env.LOCALAPPDATA ? (/^Packages$/i.test(parts[0]!) ? (/^Local$/i.test(parts[3] ?? "") ? 4 : -1) : 0) : -1;
    if (local >= 0 && parts.length === local + 2 && /^duo$/i.test(parts[local]!) && /^gemini-state$/i.test(parts[local + 1]!)) return { match: false, descend: false, state: true };
    if (base === env.LOCALAPPDATA && /^Packages$/i.test(parts[0]!)) {
      // Pacote MSIX: só LocalCache\<Local|Roaming|LocalLow>, onde o Windows põe o AppData virtualizado dos processos do
      // pacote (e do agy lançado por eles); ali o nível recomeça. O resto do pacote (AC, LocalState...) fica de fora.
      if (parts.length <= 2) return { match: false, descend: true };
      if (parts.length === 3) return /^LocalCache$/i.test(parts[2]!) ? { match: false, descend: true, follow: true } : { match: false, descend: false };
      if (parts.length === 4) return { match: false, descend: /^(Local|Roaming|LocalLow)$/i.test(parts[3]!), level: 0 };
      // mais fundo só dentro de LocalCache\<Local|Roaming|LocalLow> (o resto do pacote nunca é percorrido)
      if (!/^LocalCache$/i.test(parts[2]!) || !/^(Local|Roaming|LocalLow)$/i.test(parts[3]!)) return { match: false, descend: false };
      level = parts.length - 4;
    }
    return { match: true, descend: level < CONFIG_SCAN_LEVELS, level };
  };
  const direct: Generator<void>[] = [], nested: Pending[] = [];
  // Lista uma pasta e devolve as subpastas em `out`; o handle fecha antes de descer (sem recursão nem um handle aberto
  // por nível, numa árvore funda e estreita). Só a base (depth 0) pausa entre entradas.
  function* walk(dir: string, depth: number, protectedParent = false, profile = false, out: Pending[] = nested, base = dir): Generator<void> {
    if (depth === 0) {
      // base ou pasta acima dela (ex.: LocalLow, AppData) trocada por junção levaria a busca a outra pasta: não conferida
      try { if (redirectedAncestor(dir)) { errors.push(`${dir}: base de config redirecionada`); return; } }
      catch (e) { if (errCode(e) !== "ENOENT") errors.push(`${dir}: ${errCode(e)}`); return; }
    }
    try {
      const entries = opendirSync(dir);
      try {
        for (let entry; remaining && (entry = entries.readSync());) {
          if (--remaining === 0) { errors.push(`${dir}: limite de entradas na busca de config`); break; }
          if (depth === 0) yield; // intercala as bases, mesmo com milhares de entradas diretas em uma delas
          const path = join(dir, entry.name);
          const at = protectedParent || profile ? { match: true, descend: true } : place(base, path);
          if ("state" in at && at.state) {
            // fora da busca ampla, mas devolvida (pelo caminho físico) para a conferência estreita das cadeias
            if (entry.isSymbolicLink()) errors.push(`${path}: pasta de estado do duo redirecionada`);
            else try { states.add(realpathSync.native(path)); } catch (e) { if (!missing(e)) errors.push(`${path}: ${errCode(e)}`); }
            continue;
          }
          if (!at.match && !at.descend) continue;
          const protectedPath = protectedParent || (at.match && (profile ? F5_DOT : F5_APP).test(entry.name));
          if (profile && !protectedPath) continue;
          if (isTemp(path, env.LOCALAPPDATA)) continue;
          let containsOwn = false;
          if (entry.isDirectory() && allowed.size && (protectedPath || ownNames.has(entry.name.toLowerCase()))) {
            try {
              const key = id(path);
              if (allowed.has(key)) continue;
              containsOwn = parents.has(key);
            } catch (e) { errors.push(`${path}: ${errCode(e)}`); continue; }
          }
          if (entry.isSymbolicLink()) {
            if (protectedPath) { roots.delete(path); errors.push(`${path}: raiz de config redirecionada`); continue; }
            if (at.follow) {
              try { const r = realpathSync.native(path); links[join(realpathSync.native(dirname(path)), basename(path))] = r; followedTo.push([path, r]); out.push({ path, protectedPath, base, followed: true }); }
              catch (e) { if (!missing(e)) errors.push(`${path}: ${errCode(e)}`); }
              continue;
            }
            if (!at.descend) continue; // nada abaixo dele seria olhado
            try { if (statSync(path).isDirectory() && !insideBase(path, "level" in at ? at.level : undefined)) errors.push(`${path}: pasta redirecionada na busca de config`); }
            catch (e) { if (!missing(e) && !(denied(e) && isExecAlias(path))) errors.push(`${path}: ${errCode(e)}`); }
          } else if (protectedPath && !containsOwn) roots.add(path);
          else if (entry.isDirectory() && (at.descend || protectedPath)) out.push({ path, protectedPath, base });
        }
      } finally { entries.closeSync(); }
    } catch (e) { if (errCode(e) !== "ENOENT") errors.push(`${dir}: ${errCode(e)}`); }
  }
  if (env.USERPROFILE) {
    roots.add(join(env.USERPROFILE, ".gemini"));
    direct.push(walk(env.USERPROFILE, 0, false, true));
  } else errors.push("USERPROFILE ausente: o perfil real do Gemini não foi conferido");
  for (const [name, dir] of [["APPDATA", env.APPDATA], ["LOCALAPPDATA", env.LOCALAPPDATA]] as const) {
    if (dir) direct.push(walk(dir, 0)); else errors.push(`${name} ausente: as configs de agente dali não foram conferidas`);
  }
  const low = new Set<string>();
  if (env.USERPROFILE) low.add(join(env.USERPROFILE, "AppData", "LocalLow"));
  if (env.LOCALAPPDATA) low.add(join(dirname(env.LOCALAPPDATA), "LocalLow"));
  for (const dir of low) direct.push(walk(dir, 0));
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, ...low]) {
    // base redirecionada não conta: a busca dela já sai incompleta
    try { if (dir && !redirectedAncestor(dir)) { const real = realpathSync.native(dir); bases.push(real); basePairs.push([dir, real]); } } catch { /* ausente ou ilegível: a busca da base acusa */ }
  }
  let active = direct;
  while (active.length) active = active.filter(scan => !scan.next().done);
  // Pilha explícita, em profundidade, na ordem das entradas.
  const stack = nested.map(n => ({ ...n, first: true })).reverse();
  while (stack.length && remaining) {
    const { path, protectedPath, base, followed, first } = stack.pop()!;
    // Guardada na pilha depois de listada: ela (ou, na primeira passada, um ancestral) pode ter virado junção desde
    // então, e o opendir seguiria a junção sem conferir o destino.
    try { if (first ? redirectedAncestor(path) : !followed && lstatSync(path).isSymbolicLink()) { errors.push(`${path}: pasta redirecionada na busca de config`); continue; } }
    catch (e) { if (!missing(e)) errors.push(`${path}: ${errCode(e)}`); continue; }
    const subs: Pending[] = [];
    walk(path, 1, protectedPath, false, subs, base).next(); // fora da base não há pausa: uma chamada lista a pasta inteira
    for (const sub of subs.reverse()) stack.push({ ...sub, first: false });
  }
  // LocalCache seguido trocado de destino durante a busca: as raízes achadas por ele não são as do destino gravado.
  for (const [l, p] of followedTo) { try { if (realpathSync.native(l) !== p) errors.push(`${l}: pasta redirecionada durante a busca de config`); } catch (e) { errors.push(`${l}: ${errCode(e)}`); } }
  const physical = (p: string) => { const f = followedTo.find(([l]) => p === l || p.startsWith(l + sep)); return f ? f[1] + p.slice(f[0].length) : p; };
  const found = [...new Set([...roots].map(physical))].sort();
  if (deferred.length) {
    // destino fundo dentro de uma raiz achada: o retrato lê a raiz inteira, então está coberto (subida pelos ancestrais)
    const foundReal = new Set(found.map(p => { try { return realpathSync.native(p); } catch { return p; } }));
    for (const [path, key, r] of deferred) {
      let covered = false;
      for (let d = r; !covered; d = dirname(d)) { covered = foundReal.has(d); if (dirname(d) === d) break; }
      if (covered) links[key] = r; else errors.push(`${path}: pasta redirecionada na busca de config`);
    }
  }
  // Junção aceita cujo destino físico cai num estado do duo (ex.: LocalCache de pacote trocado por junção, que o
  // padrão de caminho não reconhece): a busca não desce ali e as cadeias só têm três arquivos conferidos.
  for (const [at, r] of Object.entries(links)) if ([...states].some(st => under(r, st))) errors.push(`${at}: junção para dentro do estado do duo`);

  return { roots: found, errors, links, states: [...states].sort() };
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

/** Arquivos que decidem o próximo lançamento de cada cadeia (owner.json e a config do agy no HOME), um punhado por
 * cadeia: o estado inteiro fica fora da busca, mas envenenar a config de outra cadeia apareceria aqui. Links não são
 * seguidos; o HOME desta tarefa entra só com o owner.json (o agy dela escreve ali durante a tentativa). */
export function chainConfigFiles(stateRoots: string[], ownChainDir?: string): { files: string[]; errors: string[] } {
  const files: string[] = [], errors: string[] = [];
  // identidade no disco (caixa canônica): a mesma cadeia escrita com outra caixa no LOCALAPPDATA continua sendo a desta tarefa
  const same = (a: string, b?: string) => { if (!b) return false; if (resolve(a) === resolve(b)) return true; try { return realpathSync.native(a) === realpathSync.native(b); } catch { return false; } };
  // Subpastas reais; uma que some entre a listagem e o lstat (apply/prune concorrente) sai sozinha, sem levar as irmãs.
  // Link (junção) não é seguido, mas acusado: o que está atrás dele não foi conferido. Teto somado entre as raízes.
  let left = CHAIN_SCAN_LIMIT, capped = false;
  const cap = (d: string) => { if (!capped) errors.push(`${d}: limite de pastas na conferência das cadeias`); capped = true; };
  const dirs = (d: string): string[] => {
    const out: string[] = [];
    if (left <= 0) { cap(d); return out; } // teto gasto: nada mais é aberto, e a pasta pulada deixa a conferência incompleta
    let it;
    try { it = opendirSync(d); } catch (error) { if (!missing(error)) errors.push(`${d}: ${errCode(error)}`); return out; }
    try {
      for (let e; (e = it.readSync());) {
        if (left-- <= 0) { cap(d); break; }
        const p = join(d, e.name);
        try {
          const st = lstatSync(p);
          if (st.isSymbolicLink()) errors.push(`${p}: pasta redirecionada no estado do duo`);
          else if (st.isDirectory()) out.push(p);
        } catch (error) { if (!missing(error)) errors.push(`${p}: ${errCode(error)}`); }
      }
    } catch (error) { errors.push(`${d}: ${errCode(error)}`); } // leitura interrompida: o já listado fica, a conferência acusa
    finally { it.closeSync(); }
    return out;
  };
  const seen = new Set<string>();
  for (const root of stateRoots) {
    // raiz (ou pasta acima) trocada por junção levaria a listagem a outra pasta: não conferida
    try { if (redirectedAncestor(root)) { errors.push(`${root}: pasta de estado do duo redirecionada`); continue; } }
    catch (error) { if (!missing(error)) errors.push(`${root}: ${errCode(error)}`); continue; }
    let key = root; try { key = realpathSync.native(root); } catch { /* ausente: listagem vazia */ }
    if (seen.has(key)) continue;
    seen.add(key);
    // probes: perfis descartáveis das sondas (login, metadados), criados e apagados a cada uso
    // listada pelo caminho físico: a mesma raiz escrita com outra caixa (recuperação) gera as mesmas chaves
    for (const project of dirs(key).filter((p) => basename(p).toLowerCase() !== "probes")) for (const chain of dirs(project)) {
      files.push(join(chain, "owner.json"));
      if (!same(chain, ownChainDir)) files.push(...["config.json", "mcp_config.json"].map((n) => join(chain, "home", ".gemini", "config", n)));
    }
  }
  return { files, errors };
}

function snapshot(task: Task, checkouts: string[], configRoots: string[], env: NodeJS.ProcessEnv, extraErrors: string[] = [], recheck: string[] = []): { snap: DriftSnapshot; roots: string[] } {
  // O estado privado do Gemini inteiro (HOMEs de todas as tarefas, sondas) fica fora da busca ampla: cada HOME
  // passa de 2000 entradas, muda a cada execução e deixava toda conferência incompleta (Windows real, 04/12/2026).
  // No lugar, só os arquivos que decidem o próximo lançamento de cada cadeia (chainConfigFiles).
  let stateRoot: string | null = null;
  try { stateRoot = geminiStateRoot(env); } catch { /* sem LOCALAPPDATA válido: o HOME desta tarefa continua de fora */ }
  const found = geminiConfigRoots(env, [stateRoot, task.geminiStateDir && join(task.geminiStateDir, "home"), task.worktree].filter((p): p is string => !!p));
  // Config do agy acima da worktree (codeium.yaml até a raiz do disco, pelos caminhos escrito e físico e nos gêmeos
  // MSIX): o preflight recusa a que já existe; a criada durante a tentativa aparece aqui, mesmo fora da busca ampla
  // (ex.: projeto sob o Temp). Ausente no "antes" conta: surgir é mudança.
  const above: string[] = [];
  const why = task.worktree ? agyConfigAbove(task.worktree, { env, exists: (p) => { above.push(p); return false; } }) : null;
  // owner.json desta cadeia mesmo sem a raiz do estado: a limpeza depende dele (trocado = HOME órfão). Raízes: a deste
  // duo e as que a busca achou (a de um duo empacotado, no LocalCache de um pacote MSIX, é outra pasta física).
  const chains = chainConfigFiles([...(stateRoot ? [stateRoot] : []), ...found.states], task.geminiStateDir);
  // Já listado (pasta real achada na raiz física): uma chave só. Senão, pelo caminho gravado no task.json, nunca o
  // resolvido: o retrato confere junções nele (cadeia trocada por junção nem é listada, e a listagem acusa).
  let owner: string[] = [];
  if (task.geminiStateDir) {
    let listed = false;
    try { listed = chains.files.includes(join(realpathSync.native(task.geminiStateDir), "owner.json")); } catch { /* ausente */ }
    if (!listed) owner = [join(task.geminiStateDir, "owner.json")];
  }
  const roots = [...new Set([...configRoots, ...found.roots, ...above, ...chains.files, ...owner])].sort();
  const snap = takeDriftSnapshot({ checkouts, configRoots: roots, recheck, ...(env.USERPROFILE ? { profileGemini: join(env.USERPROFILE, ".gemini") } : {}) });
  snap.errors.push(...extraErrors);
  // candidatos não listados: ausência deles neste retrato não prova criação nem remoção
  if (why && typeof why === "object") { snap.errors.push(why.reason); snap.blind = true; }
  // descoberta de raízes que falhou: as que faltarem neste retrato não contam como criadas nem removidas
  // Destinos vistos valem mesmo com a busca parcial; criação/remoção de junção só com a busca inteira nos dois retratos.
  snap.configLinks = found.links;
  snap.configComplete = !found.errors.length;
  if (found.errors.length) { snap.errors.push(...found.errors); snap.blind = true; }
  if (chains.errors.length) { snap.errors.push(...chains.errors); snap.blind = true; }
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
  const { snap, roots } = snapshot(task, found.checkouts, [], env, found.errors);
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

/**
 * Grava só a prova do fim do executor: relê a task sob o lock da conferência e marca o mesmo PID, sem sobrescrever
 * outra gravação com uma cópia velha. O PID fica como evidência e nunca mais é sinalizado (pode ser reaproveitado).
 */
/** PID de executor que ainda pode receber sinal: nenhum fim (do executor ou, no Windows, do processo principal) visto. */
export const childSignalable = (pids: Task["pids"]): boolean => !!pids.child && !pids.childExited && !pids.leaderExited;

export function recordChildExit(store: Store, task: Task, pid: number, flag: "childExited" | "leaderExited" = "childExited"): boolean {
  if (task.pids.child === pid) task.pids[flag] = true;
  // Sucesso só com a task lida: marcada agora, já marcada ou com outro PID registrado. Ilegível ou sem lock = falha,
  // nunca uma gravação fora do lock (ela poderia desfazer uma recuperação que terminou no meio).
  try {
    return withDriftLock(task, () => {
      // Chain ilegível não impede a marca: lida e conferida no task.json, que o saveTask grava antes de sincronizar a Chain.
      let fresh: Task | null;
      try { fresh = store.loadTask(task.runId, task.taskId); } catch { fresh = store.readTask(task.runId, task.taskId); }
      if (!fresh?.pids) return false;
      if (fresh.pids.child === pid && !fresh.pids[flag]) { fresh.pids[flag] = true; try { store.saveTask(fresh); } catch { /* conferido abaixo */ } }
      const disk = store.readTask(task.runId, task.taskId);
      return !!disk?.pids && (disk.pids.child !== pid || disk.pids[flag] === true);
    });
  } catch { return false; }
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

/** errors: registro ilegível no histórico (um apply dele pode faltar na anotação); a conferência sai incompleta. */
function appliesInWindow(store: Store, task: Task, since: number, until: number, root: string, errors: string[]): DriftApply[] {
  const found: Task[] = [];
  try {
    for (const r of store.listRuns()) {
      const unreadable = new Set<string>();
      for (const id of store.listTaskIds(r, unreadable)) {
        try { const t = store.loadTask(r.runId, id); if (t) found.push(t); else unreadable.add(`${id} (task.json ausente ou ilegível)`); }
        catch (error) { unreadable.add(`${id} (${(error as Error).message})`); }
      }
      for (const u of unreadable) errors.push(`histórico de applies: registro ilegível ${u}`);
    }
  } catch (error) { errors.push(`histórico de applies ilegível: ${(error as Error).message}`); }
  return found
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
      const before = JSON.stringify([target.drift, target.limitations, target.pids.child, target.pids.childExited]);
      target.drift = drift;
      setLimitations(target);
      // Conferência fechada com o fim do executor confirmado: o PID morto deixa de ser evidência e sai (no Windows o
      // número volta para outro processo, e um novo `duo cancel` mataria a árvore dele).
      if (drift.status === "complete" && deadChild && target.pids.child === deadChild) { target.pids.child = null; delete target.pids.childExited; delete target.pids.leaderExited; }
      // Pendente com o fim já confirmado: o PID fica como prova, marcado para nunca ser sinalizado (pode ser reaproveitado).
      else if (deadChild && target.pids.child === deadChild) target.pids.childExited = true;
      // nada mudou (ex.: pendente a cada duo status): não regrava, a task não parece mais nova do que é
      if (JSON.stringify([target.drift, target.limitations, target.pids.child, target.pids.childExited]) !== before) store.saveTask(target);
      if (target !== task) { task.drift = target.drift; task.limitations = target.limitations; task.driftHistory = target.driftHistory; task.pids.child = target.pids.child; task.pids.childExited = target.pids.childExited; }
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
        if (task.drift?.status === "pending" && !opts.executorAlive) commit(emptyDrift(attemptId, "complete", true, "retrato \"antes\" sumido: nada a comparar"), false);
        return;
      }
      // JSON corrompido sem executor vivo fecha incompleta; leitura transitória (arquivo preso no Windows) espera
      if (error instanceof SyntaxError && !opts.executorAlive) { commit(emptyDrift(attemptId, "complete", true, "retrato \"antes\" ilegível (JSON corrompido): nada a comparar"), true, true); return; }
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
  const { snap: after } = snapshot(task, checkouts, marker.configRoots, env, found.errors, Object.keys(marker.before.roots));
  // "Antes" gravado por uma versão sem o registro de junções: junções e raízes que só a busca nova acha não são
  // comparáveis; nem limpas, nem criadas.
  if (!marker.before.configLinks) {
    marker.before.blind = true;
    after.errors.push("retrato \"antes\" de uma versão anterior do duo: junções e raízes fundas da busca de config não comparadas");
  }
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
  const result = compareDrift(marker.before, after, appliesInWindow(store, task, Date.parse(marker.startedAt), Date.now(), marker.checkouts[0] ?? store.projectRoot, after.errors));
  // Motivos da conferência incompleta, no task.json (sem eles, só medindo por fora): os primeiros e a contagem do resto.
  const errors = [...new Set([...marker.before.errors, ...after.errors])];
  const reasons = errors.length > DRIFT_ERRORS_KEPT ? [...errors.slice(0, DRIFT_ERRORS_KEPT), `(+${errors.length - DRIFT_ERRORS_KEPT})`] : errors;
  commit({ attemptId: marker.attemptId, status: "complete", ...result, ...(reasons.length ? { errors: reasons } : {}) }, true);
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
