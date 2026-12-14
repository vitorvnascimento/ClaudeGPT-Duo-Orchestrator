// Conferência pós-tarefa do Gemini no Windows (decisão do dono, 2026-11-23: só avisa).
// Retrato antes/depois do checkout principal, das worktrees irmãs, do .git de cada uma e das raízes de config
// reais do agy. Só detecta, não contém. Qualquer falha de leitura ou do git deixa a conferência incompleta, nunca limpa.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";
import { gitBin, gitEnv, hashPathStrict, HookPreflightError, noHooks } from "../git.js";

type Dict = Record<string, string>;
/** indexGaps: caminhos sujos cujo lote do `ls-files -s` falhou (índice não observado, não comparado) */
/** target: pasta real atrás do caminho (junção/link redirecionado para outra worktree no mesmo commit também muda). */
export type CheckoutSnap = { head: string | null; files: Dict; index: Dict; gitlinks?: Dict; indexGaps: string[]; hidden: string[]; target?: string; targetId?: string };
export type DriftSnapshot = {
  checkouts: Record<string, CheckoutSnap>;
  roots: Record<string, Dict | "absent">;
  /** checkouts e raízes cuja observação falhou inteira: sem retrato, nunca contam como mudança */
  failed: string[];
  /** algum checkout ou a descoberta do .git dele falhou: raízes que faltam neste retrato podem não ter sido vistas */
  blind: boolean;
  errors: string[];
  /** Conteúdo dos gitlinks não observado. Marcadores antigos podem não ter este campo. */
  uncheckedSubmodules?: string[];
  /** Junções da busca de config aceitas por apontarem para dentro de uma base de AppData: caminho -> destino real.
   * Marcadores antigos podem não ter este campo. */
  configLinks?: Record<string, string>;
  /** A busca de config terminou sem erro: só então faltar uma junção prova que ela não existia. */
  configComplete?: boolean;
};
/** Conteúdo de um caminho sujo que não pôde ser lido no retrato (trava temporária, permissão). */
const UNREADABLE = "unreadable";
/** unverified: submódulos não consultados e caminhos cujo conteúdo falhou na leitura num dos retratos. */
export type DriftResult = { changed: string[]; appliedNotes: { path: string; taskId: string }[]; hiddenUnchecked: string[]; unverified: string[]; incomplete: boolean };
export type DriftApply = { taskId: string; root: string; files: string[] };

// chaves vindas do disco: sem protótipo, `__proto__` é um nome de arquivo como outro
const dict = (): Dict => Object.create(null) as Dict;
const SMALL_FILE = 256 * 1024;
// Pontos de entrada que o git executa: só eles são observados no diretório de hooks (core.hooksPath pode ser
// qualquer pasta, até a raiz do checkout). Cada um é uma raiz própria, e a raiz segue link: vale o alvo que o git roda.
const HOOK_NAMES = ["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive", "post-update", "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate", "fsmonitor-watchman", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit", "post-index-change"];
// O observador nunca pega o index.lock de um stage, commit ou `duo apply` concorrente, nunca roda o fsmonitor
// do repositório (comando arbitrário que também poderia esconder mudanças) e não confia no cache de não rastreados.
// Hooks de config (hook.<nome>.*) desligados como em toda chamada interna; sem conseguir listá-los, a observação falha
// (retrato incompleto). keepHooksPath: só a descoberta das pastas do .git, que precisa do core.hooksPath real e não
// roda hook.
function hookArgs(cwd: string): string[] | { error: string } {
  try { return noHooks(cwd); } catch (error) {
    if (!(error instanceof HookPreflightError)) throw error;
    return { error: error.message };
  }
}
function observe(cwd: string, args: string[], keepHooksPath = false, given?: string[]) {
  const got = given ?? hookArgs(cwd);
  if (!Array.isArray(got)) return { ok: false, code: null, stdout: "", stderr: got.error, error: got.error };
  let off = got;
  if (keepHooksPath) off = off.filter((a, i) => !a.startsWith("core.hooksPath=") && !off[i + 1]?.startsWith("core.hooksPath="));
  const r = spawnSync(gitBin(), ["--no-optional-locks", "-c", "core.untrackedCache=false", ...off, ...args], {
    cwd, env: gitEnv(), encoding: "utf8", shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: r.status === 0 && !r.error, code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error?.message };
}

// Avisos de fim de linha não afetam o que o status lista; qualquer outro stderr pode esconder caminhos.
const BENIGN_STDERR = /^(warning: (in the working copy of |LF will be replaced|CRLF will be replaced)|The file will have its original line endings)/;

/** Lotes de pathspecs abaixo do limite de linha de comando do Windows (32.767), contando prefixo e aspas. */
export function batchByLength(items: string[], budget: number): string[][] {
  const out: string[][] = [];
  let cur: string[] = [], used = 0;
  for (const it of items) {
    const cost = it.length + 3;
    if (cur.length && used + cost > budget) { out.push(cur); cur = []; used = 0; }
    cur.push(it);
    used += cost;
  }
  if (cur.length) out.push(cur);
  return out;
}

// checkouts observados: caminho real (para classificar a pasta de hooks) e identidade no disco dev:ino (para não descer
// neles; o texto do caminho falha em volume que ignora maiúsculas)
type Checkouts = { reals: string[]; ids: Set<string> };
const fileId = (p: string) => { const st = statSync(p, { bigint: true }); return `${st.dev}:${st.ino}`; };
// teto da varredura da pasta de hooks: core.hooksPath no perfil ou na raiz do disco vira falha daquela raiz
// (conferência incompleta), nunca uma varredura do disco; os pontos de entrada seguem conferidos à parte
const ROOT_ENTRIES = 2000;
const ROOT_HASH_BYTES = 16 * 1024 * 1024;
// Histórico por conversa do agy, só no ~/.gemini real do perfil: cresce a cada conversa (Windows real, 14/12/2026: 194
// conversas, 4.345 entradas e 629 MB, quase tudo aqui) e estourava o teto de entradas e o de bytes de hash, deixando toda
// conferência incompleta. O que o agy lê de volta numa conversa (brain, conversations, implicit) é conferido só pelos
// metadados (tipo, tamanho, mtime, ctime), com teto próprio: arquivo novo, apagado ou reescrito aparece. Logs e travas de
// presença não voltam para sessão nenhuma: só o tipo da pasta ("dx"). Nomes exatos (o agy grava em minúsculas).
const GEMINI_HISTORY_META = new Set(["antigravity-cli/brain", "antigravity-cli/conversations", "antigravity-cli/implicit"]);
const GEMINI_HISTORY_SKIP = new Set(["antigravity-cli/presence", "antigravity-cli/log"]);
const HISTORY_ENTRIES = 50_000;

function snapCheckout(co: string, out: DriftSnapshot, checkouts: Checkouts): void {
  const err = (what: string, r: { stderr: string; error?: string }) => out.errors.push(`${co}: git ${what}: ${(r.error ?? r.stderr).trim() || "falhou"}`);
  const fail = (what: string, r: { stderr: string; error?: string }) => { err(what, r); out.failed.push(co); out.blind = true; };
  // Caminho que não existe mais (irmã apagada, junção removida): ausente, não falha; o compareDrift acusa o sumiço.
  try { lstatSync(co); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; }
  // O git tem de reconhecer a própria pasta como checkout: sem o .git dela, ele subiria até o repositório de cima e o
  // retrato seria o de outro checkout (irmã que perdeu o .git parecendo limpa).
  const top = observe(co, ["rev-parse", "--show-toplevel"]);
  let same = false;
  try { same = top.ok && realpathSync.native(top.stdout.trim()) === realpathSync.native(co); } catch { /* não resolvível: diferente */ }
  if (!same) return fail("rev-parse --show-toplevel (a pasta não é mais o próprio checkout)", top);
  const head = observe(co, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  // código 1 sem stderr = repositório sem commits; qualquer outra falha é erro
  if (!head.ok && !(head.code === 1 && !head.stderr.trim() && !head.error)) return fail("rev-parse", head);
  const status = observe(co, ["status", "--ignore-submodules=all", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!status.ok) return fail("status", status);
  // status com saída 0 ainda pode pular um diretório que não conseguiu abrir
  for (const line of status.stderr.split(/\r?\n/)) if (line.trim() && !BENIGN_STDERR.test(line)) out.errors.push(`${co}: git status: ${line.trim()}`);
  const dirty: string[] = [];
  const untrackedDirs = new Set<string>(); // "?? pasta/": o git não enumerou o conteúdo (repositório aninhado)
  const parts = status.stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (entry.length < 4) continue;
    dirty.push(entry.slice(3));
    if (entry.startsWith("??") && entry.endsWith("/")) untrackedDirs.add(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && parts[i + 1]) dirty.push(parts[++i] as string);
  }
  const files = dict();
  const paths = [...new Set(dirty)];
  for (const rel of paths) {
    const h = hashPathStrict(join(co, rel));
    // Conteúdo ilegível (trava temporária, permissão): não verificado, nunca "mudado".
    if ("error" in h) { out.errors.push(h.error); files[rel] = UNREADABLE; }
    else files[rel] = "hash" in h ? h.hash : "missing";
    // Pasta inteira numa linha do status (repositório aninhado não rastreado): o conteúdo não foi enumerado nem conferido.
    // Também um caminho rastreado trocado por um checkout (o status mostra só a troca de tipo, sem "?? pasta/").
    if ("hash" in h && h.hash === "dir" && (untrackedDirs.has(rel) || existsSync(join(co, rel, ".git")))) {
      (out.uncheckedSubmodules ??= []).push(join(co, rel));
      out.errors.push(`${co}: repositório aninhado não conferido: ${rel}`);
    }
  }
  const index = dict();
  const indexGaps: string[] = [];
  // Os desligamentos de hook são lidos uma vez e vão iguais em todo lote; o orçamento os desconta com folga para o
  // escape do Windows (cada caractere pode virar dois). Sem espaço útil, uma falha só, sem um git por caminho.
  const specs = paths.map((rel) => `:(literal)${rel}`); // o índice é consultado mesmo com o conteúdo ilegível
  const off = specs.length ? hookArgs(co) : [];
  const budget = Array.isArray(off) ? 24_000 - off.reduce((n, a) => n + 2 * a.length + 3, 0) : 24_000;
  const batches = !Array.isArray(off) ? [specs] : budget < 1_000 ? [] : batchByLength(specs, budget);
  if (specs.length && Array.isArray(off) && budget < 1_000) {
    out.errors.push(`${co}: git ls-files -s: os desligamentos de hook não deixam espaço para caminhos na linha de comando`);
    indexGaps.push(...paths);
  }
  for (const batch of batches) {
    const r = observe(co, ["ls-files", "-s", "-z", "--", ...batch], false, Array.isArray(off) ? off : undefined);
    if (!r.ok) { err("ls-files -s", r); indexGaps.push(...batch.map((p) => p.slice(":(literal)".length))); continue; }
    for (const line of r.stdout.split("\0").filter(Boolean)) {
      const tab = line.indexOf("\t");
      const [mode, blob, stage] = line.slice(0, tab).split(" ");
      const path = line.slice(tab + 1);
      const val = stage === "0" ? `${mode} ${blob}` : `${mode} ${blob} ${stage}`;
      index[path] = index[path] ? `${index[path]},${val}` : val;
    }
  }
  const hidden: string[] = [];
  let gitlinks: Dict | undefined;
  const tags = observe(co, ["ls-files", "-v", "--stage", "-z"]);
  if (!tags.ok) err("ls-files -v --stage", tags);
  else {
    gitlinks = dict();
    for (const entry of tags.stdout.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t"), path = entry.slice(tab + 1);
      if (entry.startsWith("160000 ", 2)) {
        const oidStage = entry.slice("H 160000 ".length, tab);
        gitlinks[path] = gitlinks[path] ? `${gitlinks[path]},${oidStage}` : oidStage;
      }
      // minúscula = assume-unchanged; S = skip-worktree: o status omite esses caminhos
      if (entry[0] === "S" || entry[0] !== entry[0]!.toUpperCase()) hidden.push(path);
    }
    for (const path of Object.keys(gitlinks)) {
      (out.uncheckedSubmodules ??= []).push(join(co, path));
      out.errors.push(`${co}: submódulo não conferido: ${path}`);
    }
  }
  let target: string | undefined;
  // Sem alvo legível a identidade da junção não foi conferida: retrato incompleto (o apply pede --ack-drift).
  try { target = realpathSync.native(co); } catch (e) { out.errors.push(`${co}: alvo: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`); }
  // Identidade da pasta (dispositivo:inode): continuidade do checkout mesmo se outro ocupar o caminho antigo.
  let targetId: string | undefined;
  // Sem identidade a continuidade não se prova pelo nome (outro checkout pode ocupar o caminho): retrato incompleto.
  try { if (target) targetId = fileId(target); } catch (e) { out.errors.push(`${co}: identidade do checkout ilegível (${(e as NodeJS.ErrnoException).code ?? "erro"})`); }
  out.checkouts[co] = { head: head.ok ? head.stdout.trim() : null, files, index, gitlinks, indexGaps, hidden, ...(target ? { target } : {}), ...(targetId ? { targetId } : {}) };
  // .git fica fora do status: config, config.worktree (também do checkout principal), info/exclude e o diretório
  // de hooks que o git usa de fato (core.hooksPath) entram como raízes
  const dirs = observe(co, ["rev-parse", "--git-dir", "--git-common-dir", "--git-path", "hooks", "--git-path", "info/sparse-checkout"], true);
  if (!dirs.ok) { err("rev-parse --git-dir", dirs); out.blind = true; return; }
  // resolve também normaliza o absoluto: no Windows o git devolve C:/... numa worktree irmã e ".git/hooks" no checkout
  // principal; sem normalizar, a mesma pasta vira duas raízes e a segunda aparece como criada.
  const [gitDir, common, hooks, sparse] = dirs.stdout.trim().split(/\r?\n/).map((d) => resolve(co, d));
  // Pasta de hooks inteira (scripts auxiliares que um hook carrega) quando o caminho real fica no .git ou fora do
  // checkout. Dentro do checkout (ex.: core.hooksPath=., ou link/junção para ele) só os pontos de entrada: os
  // rastreados passam pelo status e os ignorados ficam fora da conferência (spec). Pasta que não resolve: só entradas.
  // Nenhum checkout observado conta como "fora" (um hooksPath absoluto no checkout principal, visto de uma irmã).
  let hooksReal: string | null = null;
  try { hooksReal = realpathSync(hooks!); }
  catch (error) {
    const c = (error as NodeJS.ErrnoException).code;
    // inacessível (não ausente): falha da raiz, nunca "removida"
    if (c !== "ENOENT" && c !== "ENOTDIR") { out.errors.push(`${hooks}: ${c ?? (error as Error).message}`); if (!out.failed.includes(hooks!)) out.failed.push(hooks!); }
  }
  const commonReal = (() => { try { return realpathSync(common!); } catch { return null; } })();
  const walkHooks = !!hooksReal && ((!!commonReal && inside(commonReal, hooksReal)) || !checkouts.reals.some((c) => inside(c, hooksReal!)));
  for (const p of new Set([join(common!, "config"), join(common!, "info"), join(gitDir!, "config.worktree"), sparse!, ...(walkHooks ? [hooks!] : []), ...HOOK_NAMES.map((n) => join(hooks!, n))])) {
    if (!(p in out.roots) && !out.failed.includes(p)) snapRoot(p, out, { skipIds: checkouts.ids }); // ponto de entrada que é pasta também tem teto
  }
}

// componente "..", não prefixo: `..hooks` é um nome válido dentro da pasta
function inside(base: string, p: string): boolean {
  const rel = relative(base, p);
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/** Primeiro link/junção no caminho, desde a raiz do volume. lstat não segue só o último componente: com
 * `AppData` (ou `D:\Profiles`) trocada por junção, `AppData\Local` parece pasta comum. Lança ENOENT. */
export function redirectedAncestor(path: string): string | null {
  let cur = parse(path).root;
  for (const part of relative(cur, path).split(sep).filter(Boolean)) {
    cur = join(cur, part);
    if (lstatSync(cur).isSymbolicLink()) return cur;
  }
  return null;
}

function listUpTo(dir: string, max: number): string[] {
  const d = opendirSync(dir);
  const names: string[] = [];
  try { for (let e = d.readSync(); e && names.length < max; e = d.readSync()) names.push(e.name); }
  finally { d.closeSync(); }
  return names;
}

function snapRoot(root: string, out: DriftSnapshot, opts: { skipIds?: Set<string>; configBudget?: { entries: number; hashBytes: number }; profileGemini?: string } = {}): void {
  const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  let real: string;
  try {
    if (opts.configBudget) {
      // Uma raiz salva pode ter ganhado uma junção no caminho desde o primeiro retrato, inclusive acima da base.
      if (redirectedAncestor(root)) throw new Error("raiz de config redirecionada");
      real = root;
    } else real = realpathSync(root); // os pontos de entrada do Git seguem o alvo
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(code(error))) { out.roots[root] = "absent"; return; }
    out.errors.push(`${root}: ${code(error)}`);
    out.failed.push(root);
    return;
  }
  // diretório só pelo tipo (o conteúdo aparece nas entradas); arquivo por tipo, tamanho, mtime, ctime e,
  // se pequeno, conteúdo (mtime e tamanho iguais não bastam: o mtime volta com utimes)
  const manifest = dict();
  const budget = opts.configBudget ?? { entries: ROOT_ENTRIES, hashBytes: ROOT_HASH_BYTES };
  let limitError = "", hashLimited = false;
  const profile = !!opts.configBudget && opts.profileGemini !== undefined && root === opts.profileGemini;
  const history = { entries: HISTORY_ENTRIES };
  const walk = (abs: string, rel: string, meta = false) => {
    let st;
    // listado mas sem metadados legíveis: desconhecido ("?"), nunca removido
    try { st = lstatSync(abs); }
    catch (error) { out.errors.push(`${abs}: ${code(error)}`); manifest[rel] = "?"; return; }
    if (st.isDirectory()) {
      if (profile && GEMINI_HISTORY_SKIP.has(rel)) { manifest[rel] = "dx"; return; }
      meta ||= profile && GEMINI_HISTORY_META.has(rel);
      manifest[rel] = "d";
      // pasta acima de um checkout (ex.: hooksPath=$HOME): não desce nele, o status cobre o que é rastreado
      if (opts.skipIds?.size) { try { if (opts.skipIds.has(fileId(abs))) return; } catch { /* lstat já passou; segue */ } }
      let names: string[];
      // listagem que falhou marca "d?": o que havia embaixo no outro retrato não conta como apagado
      // Com teto, lê as entradas aos poucos e para ao passar dele (pasta enorme não é listada inteira).
      // O orçamento é de nomes guardados (cada um vira uma entrada do manifesto): a listagem desconta o que guarda.
      // Uma entrada a mais que o orçamento prova o corte: a pasta vira "d?" e os nomes não guardados ficam de fora,
      // sem contar como apagados; listagem inteira (mesmo do tamanho exato do orçamento) prova adição e remoção.
      const pool = meta ? history : budget;
      try { names = listUpTo(abs, pool.entries + 1); }
      catch (error) { out.errors.push(`${abs}: ${code(error)}`); manifest[rel] = "d?"; return; }
      if (names.length > pool.entries) {
        names = names.slice(0, pool.entries);
        manifest[rel] = "d?";
        limitError = `mais de ${meta ? HISTORY_ENTRIES : ROOT_ENTRIES} entradas no manifesto${meta ? " (histórico do agy)" : ""}`;
      }
      pool.entries -= names.length;
      for (const n of names) walk(join(abs, n), rel === "." ? n : `${rel}/${n}`, meta);
      return;
    }
    let sig = `${st.isFile() ? "f" : st.isSymbolicLink() ? "l" : "o"}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    // link/junção dentro de uma raiz de config: o destino não é seguido nem conferido, então nada prova que não mudou
    if (st.isSymbolicLink() && opts.configBudget) { out.errors.push(`${abs}: link dentro da raiz de config não conferido`); sig += ":?"; }
    else if (st.isSymbolicLink()) {
      // Git (helper de hook por link, por exemplo): o que roda é o destino, então ele entra pelo hash; destino que não é
      // arquivo pequeno não é conferido (incompleto); link quebrado não roda nada, e o destino surgir muda a assinatura.
      let dest: string;
      try {
        const real = realpathSync(abs), t = statSync(real);
        if (!t.isFile() || t.size > SMALL_FILE || t.size > budget.hashBytes) throw new Error("destino que não é arquivo pequeno");
        budget.hashBytes -= t.size;
        const h = hashPathStrict(real, t.size);
        if (!("hash" in h)) throw new Error("error" in h ? h.error : "destino sumiu");
        dest = h.hash;
      } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes(code(error))) dest = "-";
        else { out.errors.push(`${abs}: destino do link não conferido (${code(error)})`); dest = "?"; }
      }
      sig += `:${dest}`;
    }
    if (meta && st.isFile()) sig += ":m"; // histórico: só metadados, por escolha (não é conteúdo não lido)
    else if (st.isFile() && st.size <= SMALL_FILE) {
      // sem orçamento de hash: só metadados (":?"), manifesto preservado e conferência incompleta
      if (st.size > budget.hashBytes) {
        if (!hashLimited) out.errors.push(`${root}: limite de bytes de hash no manifesto`);
        hashLimited = true;
        sig += ":?";
      } else {
        budget.hashBytes -= st.size;
        const h = hashPathStrict(abs, st.size);
        // conteúdo ilegível (arquivo travado no Windows) marca "?": compara só os metadados, e errors deixa incompleto
        if ("error" in h) { out.errors.push(h.error); sig += ":?"; }
        else if ("hash" in h) sig += `:${h.hash}`;
      }
    }
    manifest[rel] = sig;
  };
  walk(real, ".");
  if (limitError) out.errors.push(`${root}: ${limitError}`);
  out.roots[root] = manifest;
}

/** recheck: raízes já vistas num retrato anterior (ex.: o .git de uma irmã cuja junção sumiu) observadas de novo
 * mesmo sem o checkout que as revelou; sem isso, ausentes no "depois" contariam como apagadas. */
/** profileGemini: o ~/.gemini real do perfil (USERPROFILE), o único com o histórico do agy tratado à parte. */
export function takeDriftSnapshot(opts: { checkouts: string[]; configRoots: string[]; recheck?: string[]; profileGemini?: string }): DriftSnapshot {
  const out: DriftSnapshot = { checkouts: Object.create(null), roots: Object.create(null), failed: [], blind: false, errors: [] };
  const checkouts: Checkouts = { reals: [], ids: new Set() };
  for (const co of opts.checkouts) { try { checkouts.reals.push(realpathSync(co)); checkouts.ids.add(fileId(co)); } catch { /* o snapCheckout registra a falha */ } }
  for (const co of opts.checkouts) snapCheckout(co, out, checkouts);
  const configBudget = { entries: ROOT_ENTRIES, hashBytes: ROOT_HASH_BYTES };
  const failed = new Set(out.failed);
  for (const root of new Set(opts.configRoots)) {
    if (!(root in out.roots) && !failed.has(root)) snapRoot(root, out, { configBudget, profileGemini: opts.profileGemini });
  }
  // Só raiz de arquivo é observada de novo (config, config.worktree, sparse-checkout, ponto de entrada de hook). Pasta
  // que a regra de escopo de agora não percorreu (ex.: hooks dentro do checkout) fica sem comparação, nunca percorrida.
  for (const root of opts.recheck ?? []) {
    if (root in out.roots || out.failed.includes(root)) continue;
    // Tipo do alvo (statSync segue junção/link): pasta não é percorrida. O snapRoot ainda leva teto e exclusões, para o
    // caso de a entrada virar pasta entre a checagem e a leitura.
    let dir = false;
    try { dir = statSync(root).isDirectory(); } catch { /* ausente: snapRoot registra */ }
    // Pasta que a regra de agora não percorre: registra só o tipo (troca arquivo->pasta aparece) e a cobertura perdida.
    if (dir) { const m = dict(); m["."] = "d?"; out.roots[root] = m; out.errors.push(`${root}: pasta não percorrida na reconferência`); }
    else snapRoot(root, out, { skipIds: checkouts.ids });
  }
  return out;
}

function diffMaps(a: Dict, b: Dict, same = (x?: string, y?: string) => x === y): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => !same(a[k], b[k]));
}

// assinatura de raiz: tipo:tamanho:mtime:ctime[:hash|?]; com conteúdo não lido num lado, valem só os metadados
/** Link gravado sem o destino (marcador de uma build anterior, retomado depois da atualização): só os metadados do
 * link são comparáveis, e o destino fica não verificado. */
const legacyLink = (s?: string) => !!s && s.startsWith("l:") && s.split(":").length === 4;
const partialSig = (x?: string, y?: string) => !!x && !!y && (x.endsWith(":?") || y.endsWith(":?") || (x.startsWith("l:") && y.startsWith("l:") && legacyLink(x) !== legacyLink(y)));

function sameSig(x?: string, y?: string): boolean {
  if (x === y) return true;
  if (x?.startsWith("d") && y?.startsWith("d")) return true; // "d" e "d?" (diretório não listado)
  if (x === "?" || y === "?") return true; // metadados ilegíveis num lado: desconhecido (errors deixa incompleto)
  if (!x || !y || !partialSig(x, y)) return false;
  const meta = (s: string) => s.split(":").slice(0, 4).join(":");
  return meta(x) === meta(y);
}

export function compareDrift(before: DriftSnapshot, after: DriftSnapshot, applies: DriftApply[]): DriftResult {
  const changed = new Set<string>();
  const hidden = new Set<string>();
  const unverified = new Set([...(before.uncheckedSubmodules ?? []), ...(after.uncheckedSubmodules ?? [])]);
  const failed = new Set([...before.failed, ...after.failed]);
  for (const co of new Set([...Object.keys(before.checkouts), ...Object.keys(after.checkouts)])) {
    const a = before.checkouts[co], b = after.checkouts[co];
    // Caminhos ilegíveis de cada retrato disponível, mesmo de um checkout que surgiu, sumiu ou falhou no outro retrato.
    for (const m of [a?.files, b?.files]) for (const [rel, h] of Object.entries(m ?? {})) if (h === UNREADABLE) unverified.add(join(co, rel));
    if (failed.has(co)) continue; // observação falhou (já em errors): sem prova de mudança
    if (!a || !b) { changed.add(co); continue; } // checkout surgiu ou sumiu
    if (a.head !== b.head) changed.add(`${co} (HEAD)`);
    if (a.target && b.target && a.target !== b.target) changed.add(`${co} (alvo)`);
    // ausente de um lado = igual ao HEAD daquele retrato; aparecer, sumir ou mudar de hash conta
    const gaps = new Set([...a.indexGaps, ...b.indexGaps]); // índice não observado num lado: só o hash do arquivo conta
    // Conteúdo ilegível não prova mudança, mas existir num retrato e sumir no outro é observado.
    const gone = (x?: string, y?: string) => x === UNREADABLE && y === "missing";
    // Sair ou entrar no status não prova apagamento nem criação (uma regra de ignore muda isso): fica não verificado.
    for (const rel of diffMaps(a.files, b.files)) {
      const x = a.files[rel], y = b.files[rel];
      if ((x !== UNREADABLE && y !== UNREADABLE) || gone(x, y) || gone(y, x)) changed.add(join(co, rel));
    }
    // Índice só comparado quando o caminho foi consultado nos dois retratos (sujo nos dois): sujo de um lado só já aparece
    // pelo conteúdo, e um lado ilegível fica não verificado em vez de "mudado".
    for (const rel of diffMaps(a.index, b.index)) if (!gaps.has(rel) && rel in a.files && rel in b.files) changed.add(join(co, rel));
    if (a.gitlinks && b.gitlinks) {
      for (const rel of diffMaps(a.gitlinks, b.gitlinks)) changed.add(join(co, rel));
    }
    for (const rel of [...a.hidden, ...b.hidden]) hidden.add(join(co, rel));
  }
  // Junção aceita na busca de config: destino trocado, criada ou removida muda a config vista pelo caminho. Destino visto
  // nos dois retratos prova a troca mesmo com a busca parcial; criada ou removida só com a busca de config inteira nos
  // dois (falha de checkout não conta).
  if (before.configLinks && after.configLinks) {
    const complete = !!before.configComplete && !!after.configComplete;
    for (const link of new Set([...Object.keys(before.configLinks), ...Object.keys(after.configLinks)])) {
      const a = before.configLinks[link], b = after.configLinks[link];
      if (a !== b && ((a !== undefined && b !== undefined) || complete)) changed.add(`${link} (alvo)`);
    }
  }
  for (const root of new Set([...Object.keys(before.roots), ...Object.keys(after.roots)])) {
    if (failed.has(root)) continue;
    // raiz que falta num retrato: ausente, a menos que esse retrato não tenha conseguido descobrir todas
    if ((!(root in before.roots) && before.blind) || (!(root in after.roots) && after.blind)) continue;
    const a = before.roots[root] ?? "absent", b = after.roots[root] ?? "absent";
    const abs = (rel: string) => (rel === "." ? root : join(root, rel));
    // link de config não seguido: o destino nunca foi conferido, mude ou não o próprio link (criado, trocado, apagado),
    // inclusive com a raiz inteira surgindo ou sumindo durante a tentativa
    for (const m of [a, b]) if (m !== "absent") for (const [rel, sig] of Object.entries(m)) if (sig.startsWith("l:") && sig.endsWith(":?")) unverified.add(abs(rel));
    if (a === "absent" || b === "absent") { if (a !== b) changed.add(root); continue; }
    // Decide o ancestral presente mais próximo: pasta listada por inteiro ("d") prova adição e remoção embaixo dela,
    // mesmo com outra parte da raiz não listada ("d?" acima). Só os ancestrais: linear mesmo com milhares de adições.
    const unlisted = (m: Dict, rel: string) => {
      for (let p = rel; p !== ".";) {
        const i = p.lastIndexOf("/");
        p = i < 0 ? "." : p.slice(0, i);
        const v = m[p];
        if (v !== undefined) return v === "d?" || v === "dx" || v === "?";
      }
      return false;
    };
    for (const rel of diffMaps(a, b, sameSig)) {
      // presente só de um lado, sob um diretório que o outro lado não conseguiu listar: sem prova
      if ((a[rel] === undefined && unlisted(a, rel)) || (b[rel] === undefined && unlisted(b, rel))) continue;
      changed.add(abs(rel));
    }
    for (const rel of Object.keys(a)) if (b[rel] !== undefined && (a[rel]!.endsWith("?") || b[rel]!.endsWith("?") || partialSig(a[rel], b[rel])) && sameSig(a[rel], b[rel])) unverified.add(abs(rel));
  }
  const list = [...changed].sort();
  // o apply registra caminhos relativos ao checkout principal; ele não absolve o caminho (outro escritor pode ter mexido depois)
  const appliedNotes = list.flatMap((path) => applies.filter((ap) => ap.files.some((f) => normalize(resolve(ap.root, f)) === path)).map((ap) => ({ path, taskId: ap.taskId })));
  return { changed: list, appliedNotes, hiddenUnchecked: [...hidden].sort(), unverified: [...unverified].sort(), incomplete: before.errors.length > 0 || after.errors.length > 0 || unverified.size > 0 };
}
