// Operações Git não destrutivas. Este módulo nunca executa reset, clean, stash, checkout de arquivos
// ou qualquer comando que descarte alterações do usuário.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, closeSync, fchmodSync, constants as fsConstants, copyFileSync, fstatSync, openSync, readSync, writeSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync, statSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep, resolve, win32 as winPath, posix as posixPath } from "node:path";
import { tmpdir } from "node:os";
import { isDenied, normalizeRel } from "./permissions/scope.js";
import { runQuick } from "./adapters/process.js";
import { absolutePathDirs } from "./adapters/resolve.js";

/** git por caminho absoluto, achado só nas pastas absolutas do PATH: as chamadas rodam dentro de worktrees que o
 * agente escreve, e no Windows a busca padrão olha a pasta atual antes do PATH (um git.exe plantado ali rodaria). */
export function findGit(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === "win32" ? winPath : posixPath;
  const names = platform === "win32" ? ["git.exe"] : ["git"];
  // Só pastas absolutas (Windows: unidade ou UNC; entrada entre aspas sem as aspas, como o resolvedor dos executores).
  // POSIX: arquivo executável (sem X_OK, o próximo).
  for (const dir of absolutePathDirs(env.PATH ?? env.Path ?? "", platform)) {
    for (const n of names) {
      const f = p.join(dir, n);
      try { if (statSync(f).isFile() && (platform === "win32" || (accessSync(f, fsConstants.X_OK), true))) return f; } catch { /* próximo */ }
    }
  }
  return null;
}
let gitPath: string | null | undefined;
/** Caminho do git desta ponte (resolvido uma vez). Sem git absoluto no PATH, falha em vez de cair na busca padrão. */
export function gitBin(): string {
  if (gitPath === undefined) gitPath = findGit();
  if (!gitPath) throw new Error("git não encontrado numa pasta absoluta do PATH");
  return gitPath;
}

/** Hooks e fsmonitor desligados em toda chamada interna: um hook no escopo de escrita (core.hooksPath relativo)
 * editado pelo executor rodaria fora da contenção, com as permissões da ponte (ex.: post-index-change no git add).
 * `core.fsmonitor=` vazio: o git novo lê como false e o antigo (< 2.36, onde o valor é um caminho) como sem hook. */
export const NO_HOOKS = ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "-c", "core.fsmonitor=",
  // checkout nunca desce em submódulo (a consulta não vê a config de hooks dele)
  "-c", "submodule.recurse=false", "-c", "diff.submodule=short",
  "-c", "diff.ignoreSubmodules=dirty", "-c", "status.submoduleSummary=false",
  // O commit de snapshot não inicia manutenção (que pode chamar ferramentas configuradas).
  "-c", "maintenance.auto=false", "-c", "gc.auto=0",
  // Contexto fixo: diff.context=0 geraria hunks sem âncora, aplicáveis na linha errada.
  "-c", "diff.context=3"];

/** Variáveis locais de repositório herdadas (`git rev-parse --local-env-vars`) apontariam o git para outro
 * diretório ou outra config: as chamadas internas nunca as herdam. No Windows o nome ignora caixa. */
export const LOCAL_GIT_ENV = new Set(["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]);
export function gitEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => {
    const key = platform === "win32" ? k.toUpperCase() : k;
    // GIT_ATTR_SOURCE/GIT_ATTR_NOSYSTEM trocariam os atributos lidos: uma regra de filtro nova sumiria da conferência.
    // GIT_DIFF_OPTS (--unified=0) tiraria o contexto do patch. GIT_*_PATHSPECS mudariam a leitura de `:(literal)` e de
    // globs: um caminho consultado deixaria de casar e sumiria da conferência sem erro.
    return !LOCAL_GIT_ENV.has(key) && key !== "GIT_NO_LAZY_FETCH" && key !== "GIT_ALLOW_PROTOCOL" && key !== "GIT_ATTR_SOURCE" && key !== "GIT_ATTR_NOSYSTEM" && key !== "GIT_DIFF_OPTS" && !/^GIT_(LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS$/.test(key);
  }));
  // Clone parcial: objeto ausente não autoriza baixar nem iniciar auxiliar de transporte.
  // Sem refs/replace em nenhuma leitura: o patch binário reaproveita o blob de destino, e um substituto trocaria os bytes.
  return { ...clean, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" };
}

/** NO_HOOKS mais filtros, drivers de diff e hooks de config. Um hook ignora core.hooksPath e roda até no
 * `git status`: desliga um a um pelo nome (o vazio inclusive). Falha fechado (lança) quando a lista pode estar
 * incompleta: consulta que não termina com 0 (timeout, saída grande, config ilegível) ou nome que `-c` não
 * representa (`=` no nome, bytes fora do UTF-8). */
export function noHooks(cwd: string): string[] {
  const r = spawnSync(gitBin(), ["config", "--list", "--name-only", "-z"], { cwd, env: gitEnv(), timeout: 30_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error || r.status !== 0) throw new HookPreflightError(`não foi possível listar a config do git para desligar os hooks: ${r.error?.message ?? String(r.stderr ?? "")}`);
  const overrides = new Set<string>();
  let from = 0;
  while (from < r.stdout.length) {
    let end = r.stdout.indexOf(0, from); if (end < 0) end = r.stdout.length;
    const raw = r.stdout.subarray(from, end), key = raw.toString("utf8");
    from = end + 1;
    const dot = key.indexOf("."), last = key.lastIndexOf(".");
    const section = key.slice(0, dot);
    if (last <= dot || !["hook", "filter", "diff"].includes(section)) continue;
    if (!Buffer.from(key, "utf8").equals(raw)) throw new HookPreflightError("driver ou hook de config com nome fora do UTF-8 não pode ser desligado");
    const driver = key.slice(0, last);
    if (driver.includes("=")) throw new HookPreflightError(`driver ou hook de config com '=' no nome não pode ser desligado: ${driver}`);
    // Sem clean e smudge, arquivos LFS continuam ponteiros na worktree e não geram diferença por conversão.
    const settings = section === "hook" ? ["enabled=false"] : section === "filter"
      ? ["clean=", "smudge=", "process=", "required=false"] : ["textconv=", "command="];
    for (const setting of settings) overrides.add(`${driver}.${setting}`);
  }
  return [...NO_HOOKS, ...[...overrides].flatMap(setting => ["-c", setting])];
}

/** Recusa da conferência de hooks: não é "fora de um repositório" e nunca deve virar fallback de caminho. */
export class HookPreflightError extends Error {}

export function git(cwd: string, args: string[], timeoutMs = 60_000, input?: Buffer) {
  let off: string[];
  try { off = noHooks(cwd); }
  catch (error) {
    if (!(error instanceof HookPreflightError)) throw error; // git ausente etc. continua erro de configuração
    return { ok: false, code: null, stdout: "", stderr: error.message, error: error.message };
  }
  // A opção vence submodule.<nome>.ignore=none. Status e patch ainda enxergam a troca do gitlink.
  // Valor vazio de diff.command/textconv não basta: a geração de diff deve ignorar ambos.
  if (args[0] === "diff") args = ["diff", "--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv", ...args.slice(1)];
  if (args[0] === "status") args = ["status", "--ignore-submodules=dirty", ...args.slice(1)];
  return runQuick(gitBin(), [...off, ...args], { cwd, env: gitEnv(), timeoutMs, input });
}

export function repoRoot(cwd: string): string | null {
  // rev-parse não escreve índice nem refs: nunca roda hook, então não depende da consulta (cancel/status seguem
  // achando a raiz certa mesmo quando a config tem um hook que a ponte recusa). Só "não é repositório" vira null:
  // outra falha (config malformada) para o comando em vez de cair para a subpasta como raiz.
  const r = runQuick(gitBin(), [...NO_HOOKS, "rev-parse", "--show-toplevel"], { cwd, env: { ...gitEnv(), LC_ALL: "C" } });
  if (r.ok) return r.stdout.trim();
  if (r.error) throw new Error(`git rev-parse não executou: ${r.error}`);
  // só a busca comum sem repositório; "not a git repository: <caminho>" (link de worktree quebrado) lança
  if (/not a git repository \(or any/i.test(r.stderr)) return null;
  throw new Error(`git rev-parse falhou: ${r.stderr.trim()}`);
}

export function headCommit(cwd: string): string | null {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return r.ok ? r.stdout.trim() : null;
}

/** Arquivos rastreados + não rastreados não ignorados sob os caminhos dados. */
export function listFiles(cwd: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const r = git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths]);
  if (!r.ok) return [];
  return [...new Set(r.stdout.split("\0").filter(Boolean))];
}

/** Caminhos com alteração no working tree (inclui não rastreados). */
export function dirtyPaths(cwd: string): string[] {
  const r = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!r.ok) return [];
  const out: string[] = [];
  const parts = r.stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    out.push(entry.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      const orig = parts[++i];
      if (orig) out.push(orig);
    }
  }
  return [...new Set(out)];
}

export function hashPath(abs: string): string | null {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${readlinkSync(abs)}`;
    if (!st.isFile()) return null;
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}

// buffer único reaproveitado: a leitura é síncrona, então nunca há duas em andamento
const HASH_CHUNK = Buffer.allocUnsafe(1024 * 1024);

/** Como hashPath, mas erro de leitura (arquivo travado, sem permissão) nunca se confunde com ausência. */
export function hashPathStrict(abs: string, maxBytes = Infinity): { hash: string } | { missing: true } | { error: string } {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return { hash: `link:${readlinkSync(abs)}` };
    if (st.isDirectory()) return { hash: "dir" };
    if (!st.isFile()) return { hash: "other" };
    // leitura em blocos: um arquivo enorme não vira um buffer do mesmo tamanho
    const h = createHash("sha256");
    const fd = openSync(abs, "r");
    try {
      for (let n; (n = readSync(fd, HASH_CHUNK, 0, Math.min(HASH_CHUNK.length, maxBytes + 1), null)) > 0;) {
        if (n > maxBytes) return { error: `${abs}: limite de bytes de hash excedido` };
        h.update(HASH_CHUNK.subarray(0, n));
        maxBytes -= n;
      }
    } finally { closeSync(fd); }
    return { hash: h.digest("hex") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { missing: true };
    return { error: `${abs}: ${code ?? (error as Error).message}` };
  }
}

export type TreeState = {
  head: string | null;
  /** rel -> sha256 (null = inexistente) para arquivos do escopo e arquivos sujos. */
  hashes: Record<string, string | null>;
  scopeFiles: string[];
};

export function captureState(root: string, scopeRels: string[]): TreeState {
  const scopePaths = scopeRels.filter((r) => r !== ".");
  const scopeFiles = scopeRels.includes(".") ? listFiles(root, ["."]) : listFiles(root, scopePaths);
  // Arquivos explicitamente autorizados que ainda não existem também entram (hash null).
  for (const r of scopePaths) if (!scopeFiles.includes(r) && !existsSync(join(root, r))) scopeFiles.push(r);
  const keys = new Set([...scopeFiles, ...dirtyPaths(root)]);
  const hashes: Record<string, string | null> = {};
  for (const k of keys) hashes[k] = hashPath(join(root, k));
  return { head: headCommit(root), hashes, scopeFiles };
}

export type ChangeSet = { changed: string[]; created: string[]; deleted: string[] };

export function diffStates(root: string, before: TreeState, scopeRels: string[]): ChangeSet {
  const after = captureState(root, scopeRels);
  const keys = new Set([...Object.keys(before.hashes), ...Object.keys(after.hashes)]);
  const changed: string[] = [];
  const created: string[] = [];
  const deleted: string[] = [];
  for (const k of [...keys].sort()) {
    const a = k in before.hashes ? before.hashes[k] : hashPathIfClean(root, k, before);
    const b = k in after.hashes ? after.hashes[k] : hashPath(join(root, k));
    if (a === b) continue;
    changed.push(k);
    if (a === null && b !== null) created.push(k);
    if (a !== null && b === null) deleted.push(k);
  }
  return { changed, created, deleted };
}

// Arquivo que não estava sujo nem no escopo antes estava igual ao HEAD (ou não existia).
// Se agora aparece como sujo, mudou: o sentinela nunca coincide com um hash.
function hashPathIfClean(root: string, rel: string, before: TreeState): string | null {
  if (!before.head) return null;
  return git(root, ["cat-file", "-e", `${before.head}:${rel}`]).ok ? "clean-at-head" : null;
}

/** Copia os arquivos do escopo para permitir diff exato do que o executor mudou (preserva alterações prévias). */
export function snapshotFiles(root: string, files: string[], dest: string, maxBytes: number): { saved: string[]; skipped: string[] } {
  const saved: string[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const rel of files) {
    const src = join(root, rel);
    let size: number;
    try {
      const st = lstatSync(src);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (total + size > maxBytes) {
      skipped.push(rel);
      continue;
    }
    const target = join(dest, rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(src, target);
    total += size;
    saved.push(rel);
  }
  return { saved, skipped };
}

/** Diff unificado entre o snapshot e o estado atual, com cabeçalhos relativos ao projeto. */
export function diffAgainstSnapshot(root: string, snapshotDir: string, rels: string[]): string {
  const empty = join(snapshotDir, ".duo-empty");
  if (!existsSync(empty)) {
    mkdirSync(snapshotDir, { recursive: true });
    writeFileSync(empty, "");
  }
  const chunks: string[] = [];
  for (const rel of rels) {
    const before = join(snapshotDir, rel);
    const after = join(root, rel);
    const hasBefore = existsSync(before);
    const hasAfter = existsSync(after);
    const r = git(root, ["diff", "--no-index", "--no-color", "--", hasBefore ? before : empty, hasAfter ? after : empty]);
    const body = r.stdout.split("\n");
    const hunkStart = body.findIndex((l) => l.startsWith("@@") || l.startsWith("Binary files"));
    if (hunkStart === -1) continue;
    chunks.push(
      [`diff --git a/${rel} b/${rel}`, hasBefore ? `--- a/${rel}` : "--- /dev/null", hasAfter ? `+++ b/${rel}` : "+++ /dev/null", ...body.slice(hunkStart)].join("\n").trimEnd(),
    );
  }
  return chunks.length ? `${chunks.join("\n")}\n` : "";
}

/** A pasta é uma worktree ligada registrada neste repositório (não a principal, sem link no último componente).
 * Retomada usa o caminho salvo: se ele passou a apontar para outro checkout, a ponte não escreve lá. */
export function isLinkedWorktree(root: string, path: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
    const real = realpathSync.native(path);
    // -z: caminho com quebra de linha continua inteiro.
    // git anterior ao 2.36 não tem -z: lista por linha (caminho com quebra de linha então não confere e recusa).
    let r = git(root, ["worktree", "list", "--porcelain", "-z"]);
    const nul = r.ok;
    if (!nul) r = git(root, ["worktree", "list", "--porcelain"]);
    if (!r.ok) return false;
    const listed = r.stdout.split(nul ? "\0" : /\r?\n/).filter((l) => l.startsWith("worktree ")).map((l) => { try { return realpathSync.native(l.slice(9)); } catch { return null; } });
    // Nunca a principal nem o próprio projeto (que pode ser uma worktree ligada de outro checkout).
    if (listed[0] === real || real === realpathSync.native(root) || !listed.slice(1).includes(real)) return false;
    // O registro pode estar velho: confere os metadados vivos. A pasta é o próprio topo, usa o .git comum deste
    // repositório e um git-dir de worktree ligada cujo gitdir aponta de volta para ela (pasta comum ou outro checkout
    // no mesmo caminho não passam).
    // Um valor por chamada (caminho com quebra de linha não se divide); só o terminador do git sai.
    const one = (cwd: string, flag: string): string => {
      const r = git(cwd, ["rev-parse", flag]);
      if (!r.ok) throw new Error(flag);
      return realpathSync.native(resolve(cwd, r.stdout.replace(/\r?\n$/, "")));
    };
    const [top, gitDir, common] = ["--show-toplevel", "--git-dir", "--git-common-dir"].map((f) => one(path, f));
    const rootCommon = one(root, "--git-common-dir");
    if (top !== real || common !== rootCommon || dirname(gitDir!) !== join(rootCommon, "worktrees")) return false;
    const back = readFileSync(join(gitDir!, "gitdir"), "utf8").trim();
    return realpathSync.native(dirname(resolve(gitDir!, back))) === real;
  } catch { return false; }
}

export function worktreeAdd(root: string, path: string, commit: string) {
  // Só registra; o preenchimento roda no destino, com a config dele (includeIf gitdir pode trazer outros hooks).
  const added = git(root, ["worktree", "add", "--detach", "--no-checkout", path, commit], 120_000);
  if (!added.ok) return added;
  // Preenche só a worktree que acabou de registrar (registro, gitdir e back-pointer conferidos), e com read-tree,
  // que recusa sobrescrever arquivo já presente: nunca apaga trabalho de um checkout que tenha tomado o lugar.
  if (!isLinkedWorktree(root, path)) return { ...added, ok: false, stderr: `a worktree nova não confere com o registro; remova à mão se for do duo: ${path}` };
  // índice vazio = a worktree que este add acabou de criar sem checkout; outro checkout no lugar nunca é preenchido
  const index = git(path, ["ls-files", "-z"]);
  const filled = !index.ok ? index : index.stdout ? { ...index, ok: false, stderr: `a worktree nova já tem índice: ${path}` } : git(path, ["read-tree", "-m", "-u", "HEAD"], 120_000); // o HEAD destacado que o add fixou (HEAD~1 resolveria de novo no destino)
  // Falhou: nunca remove (o conteúdo pode não ser do duo, e o remove roda status no destino): fica para inspeção.
  return filled.ok ? filled : { ...filled, stderr: `${filled.stderr}\nworktree incompleta mantida para inspeção: ${path}` };
}

/** Inclui o estado não commitado sem tocar no índice do projeto e sem levar caminhos privados. */
/**
 * Link só é seguro se for relativo, apontar para um arquivo (não diretório) dentro do projeto e não negado,
 * e continuar dentro da cópia; senão vira porta para fora dela (ou de volta ao projeto).
 */
function unsafeLink(root: string, rel: string, allowed: (rel: string) => boolean): boolean {
  const src = join(root, rel);
  const raw = readlinkSync(src);
  if (isAbsolute(raw)) return true;
  let target: string;
  try {
    const real = realpathSync(src);
    if (statSync(real).isDirectory()) return true;
    target = relative(realpathSync(root), real);
  } catch { return true; }
  if (target.startsWith("..") || isAbsolute(target) || !allowed(target.split(sep).join("/"))) return true;
  const inCopy = normalize(join(dirname(rel), raw));
  return inCopy.startsWith("..") || isAbsolute(inCopy);
}

/**
 * Caminho com atributo `filter` (o git add sem filtros gravaria o conteúdo bruto, ex.: git-crypt em claro no banco de
 * objetos). worktreeOnly: só os .gitattributes do disco (um índice vazio inexistente; nada é gravado).
 */
/** Nomes da saída `-z` do git em UTF-8 estrito: um byte inválido viraria U+FFFD e a conferência olharia outro nome. */
function zNames(r: { stdoutBytes?: Buffer; stdout: string }): { names: string[] } | { bad: string } {
  const bytes = r.stdoutBytes ?? Buffer.from(r.stdout, "utf8");
  // ignoreBOM: sem ele um U+FEFF inicial some e o nome vira o de outro arquivo
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const names: string[] = [];
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i < bytes.length && bytes[i] !== 0) continue;
    const part = bytes.subarray(start, i);
    start = i + 1;
    if (!part.length) continue;
    try { names.push(strict.decode(part)); } catch { return { bad: part.toString("utf8") }; }
  }
  return { names };
}

/** Caminhos que o patch toca, lidos dos próprios bytes: a lista gravada na verificação passa pela redação de segredos. */
export function patchPaths(cwd: string, patch: Buffer): { paths: string[] } | { error: string } {
  const r = git(cwd, ["apply", "--numstat", "-z", "-"], 60_000, patch);
  if (!r.ok) return { error: `git apply --numstat falhou: ${r.stderr.trim().slice(0, 400)}` };
  const z = zNames(r);
  if ("bad" in z) return { error: "o patch nomeia um caminho que não é UTF-8 válido" };
  const paths: string[] = [];
  for (let i = 0; i < z.names.length; i++) {
    const m = /^(?:-|\d+)\t(?:-|\d+)\t([\s\S]*)$/.exec(z.names[i]!);
    if (!m) return { error: "saída inesperada do git apply --numstat" };
    // Renomeação com -z: campo vazio, seguido de origem e destino em entradas próprias.
    if (m[1]) paths.push(m[1]);
    else { if (i + 2 >= z.names.length) return { error: "saída inesperada do git apply --numstat" }; paths.push(z.names[i + 1]!, z.names[i + 2]!); i += 2; }
  }
  return { paths: [...new Set(paths)] };
}

/** attr.tree da config deste checkout, resolvido para o id da árvore. Só ausente ou vazio conta como não definido;
 * falha na leitura ou valor que não é árvore recusa (fail-closed: é a única conferência da regra que vive lá). */
/** GIT_ATTR_SOURCE herdado: as chamadas internas o tiram (gitEnv), mas o git do usuário lê dele; uma regra de filtro
 * que só existe nessa árvore precisa ser conferida à parte. No Windows o nome ignora caixa. */
function inheritedAttrSource(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const hit = Object.entries(env).find(([k]) => (platform === "win32" ? k.toUpperCase() : k) === "GIT_ATTR_SOURCE");
  return hit?.[1] || undefined;
}

/** Resolve uma expressão de árvore de atributos (attr.tree ou GIT_ATTR_SOURCE) para o id; recusa se não for árvore. */
function resolveAttrTree(cwd: string, value: string, label: string): { tree: string } | { error: string } {
  // Resolve a expressão como está (HEAD:src incluso) e só depois descasca o id até a árvore.
  const obj = runQuick(gitBin(), ["rev-parse", "--verify", "--quiet", "--end-of-options", value], { cwd, env: gitEnv() });
  const objId = obj.stdout.trim();
  const oid = obj.ok && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(objId)
    ? runQuick(gitBin(), ["rev-parse", "--verify", "--quiet", `${objId}^{tree}`], { cwd, env: gitEnv() }) : obj;
  const id = oid.stdout.trim();
  if (!obj.ok || !oid.ok || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id)) return { error: `${label} não resolve para uma árvore (${value}); a conferência de filtros recusa o arquivo` };
  return { tree: id };
}

/** Config herdada por ambiente (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_PARAMETERS). O gitEnv a remove de toda
 * chamada interna, mas o git do usuário a lê, e qualquer chave dela pode mudar os atributos (core.attributesFile,
 * attr.tree, core.ignoreCase, includes condicionais): a conferência de filtros recusa em vez de reproduzir uma parte. */
export function inheritedConfigRefusal(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { error: string } | null {
  // GIT_CONFIG_COUNT=0 não traz chave nenhuma; vazio não é ausente (GIT_INDEX_FILE="" lê um índice vazio). Índice,
  // repositório ou worktree alternativos também mudam de onde o git do usuário lê o .gitattributes (o gitEnv os
  // remove das sondas).
  const hit = Object.entries(env).find(([k, v]) => { const key = platform === "win32" ? k.toUpperCase() : k; return v !== undefined && (/^GIT_(CONFIG_PARAMETERS|INDEX_FILE|DIR|WORK_TREE|COMMON_DIR)$/.test(key) || (key === "GIT_CONFIG_COUNT" && !/^\s*0+\s*$/.test(v))); });
  return hit ? { error: `variável do git herdada por ambiente (${hit[0]}) pode mudar os atributos de filtro e não é conferida; rode o duo sem ela` } : null;
}

function configuredAttrTree(cwd: string): { tree?: string } | { error: string } {
  const r = runQuick(gitBin(), ["config", "--get", "--null", "attr.tree"], { cwd, env: gitEnv() });
  if (!r.ok) return r.code === 1 && !r.error ? {} : { error: `não foi possível ler o attr.tree da config: ${r.error ?? r.stderr.trim()}` };
  // Bytes fora do UTF-8 virariam U+FFFD e poderiam nomear outra árvore: recusa em vez de procurar um nome trocado.
  const raw = r.stdoutBytes ?? Buffer.from(r.stdout, "utf8");
  const end = raw.indexOf(0);
  const bytes = raw.subarray(0, end < 0 ? raw.length : end);
  let value: string;
  try { value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return { error: "attr.tree da config não é UTF-8 válido; a conferência de filtros recusa o arquivo" }; }
  if (!value) return {};
  return resolveAttrTree(cwd, value, "attr.tree da config");
}

export function gitFilterHit(cwd: string, list: string[], worktreeOnly = false, baseTree?: string, cached = false): { path: string; filter: string } | { error: string } | null {
  if (!list.length) return null;
  const envConfig = inheritedConfigRefusal();
  if (envConfig) return envConfig;
  // As sondas de disco/índice ignoram o attr.tree (ele esconderia o .gitattributes); a árvore configurada do próprio
  // checkout vira uma sonda à parte. Qualquer das fontes recusa o arquivo.
  if (!baseTree && !cached) {
    const configured = configuredAttrTree(cwd);
    if ("error" in configured) return configured;
    if (configured.tree) { const hit = gitFilterHit(cwd, list, false, configured.tree); if (hit) return hit; }
    const source = inheritedAttrSource();
    if (source) {
      // Resolve no próprio checkout; numa worktree destacada do duo (.duo/worktrees/<id>) uma expressão do checkout
      // de origem (`@{upstream}`) não existe, então tenta lá em seguida. O id vale nas duas (banco comum).
      const own = resolveAttrTree(cwd, source, "GIT_ATTR_SOURCE herdado");
      const origin = "error" in own && /[\\/]\.duo[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(cwd) ? resolve(cwd, "..", "..", "..") : null;
      const fallback = origin ? resolveAttrTree(origin, source, "GIT_ATTR_SOURCE herdado") : null;
      const sourced = fallback && !("error" in fallback) ? fallback : own;
      if ("error" in sourced) return sourced;
      const hit = gitFilterHit(cwd, list, false, sourced.tree); if (hit) return hit;
    }
  }
  const off = [...noHooks(cwd), "-c", "attr.tree="];
  // Índice vivo: um .gitattributes em conflito o git não lê do índice (a regra dele sumiria), então recusa.
  if (cached && !baseTree) {
    const u = spawnSync(gitBin(), [...off, "ls-files", "-u", "-z"], { cwd, env: gitEnv(), encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (u.status !== 0 || u.error) return { error: `git ls-files -u: ${u.error?.message ?? u.stderr.trim()}` };
    if (u.stdout.split("\0").some((l) => /(^|\/)\.gitattributes$/.test(l.slice(l.indexOf("\t") + 1)))) return { error: "há .gitattributes em conflito no índice; resolva o conflito antes" };
  }
  // Sem rastreio: ele vai para o stderr, que aqui só pode trazer aviso de atributo ilegível. O Trace2 também
  // liga pela config global/de sistema (trace2.*Target); a variável de ambiente vence a config.
  const base = { ...Object.fromEntries(Object.entries(gitEnv()).filter(([key]) => !/^GIT_TRACE/i.test(key))), GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" };
  const index = join(tmpdir(), `duo-sem-indice-${process.pid}-${randomUUID()}`);
  const env = worktreeOnly || baseTree ? { ...base, GIT_INDEX_FILE: index } : base;
  let attrs;
  try {
    // Regras da base (índice temporário com a árvore dela): o executor pode ter mudado o .gitattributes junto.
    if (baseTree) {
      const read = spawnSync(gitBin(), [...off, "read-tree", baseTree], { cwd, env, encoding: "utf8", timeout: 60_000, windowsHide: true });
      if (read.status !== 0 || read.error) return { error: `não foi possível conferir os atributos de filtro da base: ${read.error?.message ?? read.stderr.trim()}` };
    }
    // --all omite o atributo não especificado (um driver chamado "unspecified" não se confunde com ausência)
    attrs = spawnSync(gitBin(), [...off, "check-attr", ...(baseTree || cached ? ["--cached"] : []), "-z", "--stdin", "--all"], {
      cwd, env, input: list.join("\0") + "\0", encoding: "utf8", timeout: 60_000, windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    rmSync(index, { force: true });
  }
  // Arquivo de atributos ilegível só gera aviso com saída 0: a regra de filtro dele pode estar faltando.
  if (attrs.status !== 0 || attrs.error || attrs.stderr.trim()) return { error: `não foi possível conferir os atributos de filtro: ${attrs.error?.message ?? attrs.stderr.trim()}` };
  const fields = attrs.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 1] !== "filter") continue;
    const filter = fields[i + 2]!;
    // -filter sai "unset", igual a filter=unset: com driver "unset" na config, recusa (o git não distingue)
    if (filter !== "unset" || off.includes("filter.unset.clean=")) return { path: fields[i]!, filter };
  }
  return null;
}

/** Grupos que um arquivo ou pasta criado agora numa pasta ganha: o da pasta (BSD/macOS, ou setgid) ou o egid
 * (Linux; lá conta também o da pasta, pela opção de montagem grpid). */
export function newGids(dir: { mode: number; gid: number }, platform: NodeJS.Platform = process.platform, egid: number = process.getegid?.() ?? -1): number[] {
  return (dir.mode & 0o2000) || platform !== "linux" ? [dir.gid] : [egid, dir.gid];
}

/** O arquivo recriado (o git apaga e cria de novo) com outro grupo dá acesso a mais alguém? O grupo novo passa a ter
 * os bits de grupo (antes tinha os de outros); o grupo antigo passa a ter os de outros (antes, os de grupo). */
export function regroups(st: { mode: number; gid: number }, dir: { mode: number; gid: number }, mask: number,
  platform: NodeJS.Platform = process.platform, egid: number = process.getegid?.() ?? -1): boolean {
  const next = ((st.mode & 0o100) ? 0o777 : 0o666) & ~mask;
  const gain = ((next >> 3) & 7 & ~(st.mode & 7)) | (next & 7 & ~((st.mode >> 3) & 7));
  return gain !== 0 && newGids(dir, platform, egid).some((g) => g !== st.gid);
}

/** Leitura de grupo e de outros que o arquivo tem de fato na origem: os bits dele e o x de cada pasta acima dentro do
 * projeto, mais as pastas `outside` (acima do projeto que não protegem também o banco de objetos). Cota por baixo, pela
 * classe POSIX: quem é do grupo da pasta usa o x de grupo dela (sem cair no de outros). */
export function reachableRead(root: string, rel: string, f: { mode: number; gid: number }, outside: readonly string[] = []): number {
  let read = f.mode & 0o044;
  const segs = rel.split("/").slice(0, -1);
  const dirs = [...outside, ...segs.map((_, i) => join(root, segs.slice(0, i + 1).join("/")))];
  for (const path of dirs) {
    if (!read) break;
    const d = lstatSync(path), gx = (d.mode & 0o010) !== 0, ox = (d.mode & 0o001) !== 0, same = d.gid === f.gid;
    read &= (ox && (same || gx) ? 0o004 : 0) | ((same ? gx : gx && ox) ? 0o040 : 0);
  }
  return read;
}

/** Como um objeto solto do banco sai (blob do snapshot ou do backup do apply): 0444 menos o umask, mais o
 * core.sharedRepository, com o grupo da pasta de objetos. */
export type ObjectAccess = { read: number; gids: number[]; outside: string[] };
/** `cwd`: o checkout cujo git grava os objetos (config dele, worktree incluída); `source`: o checkout da origem. */
export function objectAccess(cwd: string, mask: number, source: string = cwd): ObjectAccess | { error: string } {
  const shared = runQuick(gitBin(), ["config", "--get", "core.sharedRepository"], { cwd, env: gitEnv() });
  if (!shared.ok && !(shared.code === 1 && !shared.error)) return { error: `não foi possível ler o core.sharedRepository: ${shared.error ?? shared.stderr.trim()}` };
  const v = shared.ok ? shared.stdout.trim().toLowerCase() : null;
  // ausente: só o umask; chave sem valor vale group; valor desconhecido conta como o mais aberto
  // número: o git lê 0/1/2 (com zeros à esquerda) como umask/group/everybody antes de tratar como modo octal
  const num = v !== null && /^[0-7]+$/.test(v) ? parseInt(v, 8) : null;
  const extra = v === null || /^(false|no|off|umask)$/.test(v) || num === 0 ? 0 : /^(|group|true|yes|on)$/.test(v) || num === 1 ? 0o040
    : num === 2 || /^(all|world|everybody)$/.test(v) ? 0o044 : num !== null ? num & 0o044 : 0o044;
  const objects = runQuick(gitBin(), ["rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd, env: gitEnv() });
  try {
    if (!objects.ok) throw new Error(objects.stderr.trim());
    const dir = objects.stdout.trim();
    // o blob nasce em objects/xx: o grupo vem dela (as que já existem) ou, numa nova, de objects/
    const fan = readdirSync(dir).filter((n) => /^[0-9a-f]{2}$/.test(n)).map((n) => lstatSync(join(dir, n)));
    const gids = [...new Set([lstatSync(dir), ...fan].flatMap((d) => newGids(d)))];
    // pastas acima da origem que não estão acima do banco (worktree ligada, .git em outro lugar) não o protegem
    const src = realpathSync(source), obj = realpathSync(dir), outside: string[] = [];
    for (let d = src; !(obj === d || obj.startsWith(d.endsWith(sep) ? d : d + sep)); d = dirname(d)) { outside.push(d); if (dirname(d) === d) break; }
    return { read: ((0o444 & ~mask) | extra) & 0o044, gids, outside };
  } catch (error) { return { error: `não foi possível ler a pasta de objetos do git: ${(error as Error).message}` }; }
}
/** Os bytes ficariam legíveis além da origem no banco de objetos (outros, ou outro grupo)? `read`: a leitura de grupo e
 * de outros que a origem dá de fato (reachableRead). */
export function objectExposes(f: { read: number; gid: number }, access: Pick<ObjectAccess, "read" | "gids">): boolean {
  const og = access.read & 0o040, oo = access.read & 0o004, sg = f.read & 0o040, so = f.read & 0o004;
  if (oo && !so) return true;
  // com outro grupo: o grupo novo (antes "outros") e o antigo (agora "outros") não podem ganhar leitura
  return access.gids.some((g) => g === f.gid ? !!og && !sg : (!!og && !so) || (!!oo && !sg));
}

/** O git decide a execução pelo bit do dono (100755 vs 100644) e recria com 0777 ou 0666 menos o umask. */
export function widens(mode: number, mask: number): boolean {
  return ((((mode & 0o100) ? 0o777 : 0o666) & ~mask) & ~mode & 0o777) !== 0;
}

export function nestedRoots(root: string, paths: string[]): string[] {
  const gitAt = new Map<string, boolean>();
  const nestedRoot = (rel: string): string | null => {
    if (rel.endsWith("/")) return rel;
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join("/");
      let has = gitAt.get(d);
      if (has === undefined) gitAt.set(d, has = existsSync(join(root, d, ".git")));
      if (has) return `${d}/`;
    }
    return null;
  };
  return [...new Set(paths.map(nestedRoot).filter((d): d is string => d !== null))];
}

export function worktreeSnapshot(root: string, wt: string, opts: { deny: string[]; maxBytes: number; excludePaths?: readonly string[] }): { ok: true; snapshot: string | null; copiedBytes: number } | { ok: false; error: string } {
  // Tudo é comparado com o commit da worktree (o capturado), não com o HEAD vivo do projeto: se ele já trocou, recusa
  // antes de ler qualquer conteúdo, e um HEAD que troque depois não muda a base dos diffs nem dos filtros.
  // Antes de enumerar: com checkout limpo pela visão sem as variáveis, a lista sairia vazia e nada recusaria.
  const inherited = inheritedConfigRefusal();
  if (inherited) return { ok: false, error: inherited.error };
  const baseCommit = headCommit(wt);
  if (!baseCommit) return { ok: false, error: "a worktree do snapshot não tem commit-base" };
  if (headCommit(root) !== baseCommit) return { ok: false, error: "o HEAD do projeto mudou desde a criação da worktree; o snapshot é recusado" };
  const tracked = git(root, ["diff", baseCommit, "--name-only", "--no-renames", "-z"]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!tracked.ok || !untracked.ok) return { ok: false, error: tracked.stderr || untracked.stderr };
  const excluded = new Set(opts.excludePaths ?? []);
  const allowed = (rel: string) => !excluded.has(rel) && rel !== ".duo" && !rel.startsWith(".duo/") && !isDenied(rel, opts.deny);
  const trackedNames = zNames(tracked), untrackedNames = zNames(untracked);
  if ("bad" in trackedNames || "bad" in untrackedNames) return { ok: false, error: `nome de arquivo que não é UTF-8 válido: ${"bad" in trackedNames ? trackedNames.bad : (untrackedNames as { bad: string }).bad}` };
  const trackedFiles = trackedNames.names;
  // "pasta/" é um repositório aninhado: omitido, o executor criaria nele arquivos que o apply levaria para o outro
  // checkout; copiado, viraria parte do projeto. Recusa com o motivo em vez de escolher.
  // Dentro de uma pasta que o projeto já rastreia, o git não para no `.git` interno: lista os arquivos um a um, e um
  // rastreado alterado ali também mudaria o outro checkout. Por isso os dois lados passam pela conferência de ancestrais.
  const nested = nestedRoots(root, [...trackedFiles, ...untrackedNames.names].filter(allowed));
  if (nested.length) return { ok: false, error: `repositório aninhado não rastreado no checkout: ${nested.join(", ")}; o snapshot é recusado (registre-o como submódulo, ignore-o no .gitignore ou mova-o para fora)` };
  const newFiles = untrackedNames.names.filter((rel) => allowed(rel));
  let copiedBytes = 0;
  try {
    // Conta tudo antes de aplicar até mesmo o diff rastreado: limite excedido nunca deixa cópia parcial executável.
    const allowedTracked = trackedFiles.filter(allowed);
    const paths = [...allowedTracked, ...newFiles];
    // Atributos efetivos dos dois lados: a origem decide o que mudou, a worktree (com os .gitattributes copiados)
    // decide o que o `git add` sem filtros gravaria; um .gitattributes ignorado só existe na origem.
    const filtered = (cwd: string, list: string[], worktreeOnly = false, baseTree?: string, cached = false): { ok: false; error: string } | null => {
      const hit = gitFilterHit(cwd, list, worktreeOnly, baseTree, cached);
      return !hit ? null : { ok: false, error: "error" in hit ? hit.error : `arquivo com filtro do git (filter=${hit.filter}) alterado no checkout: ${hit.path}; commite ou descarte antes de delegar` };
    };
    // Também a regra do commit-base (uma mudança local pode ter tirado a linha de filtro do .gitattributes) e a do
    // índice vivo (regra só staged: o disco sem ela e o git então não consulta o índice).
    const sourceFiltered = filtered(root, paths) ?? filtered(root, paths, false, undefined, true) ?? filtered(root, paths, false, baseCommit);
    if (sourceFiltered) return sourceFiltered;
    // Hard link: outro nome do mesmo arquivo pode ser um caminho negado; a cópia viraria arquivo comum legível.
    const sizes = new Map<string, number>();
    const mask = process.platform === "win32" ? null : (() => { const m = process.umask(0o022); process.umask(m); return m; })();
    const access = mask === null ? null : objectAccess(wt, mask, root);
    const hardLinked = (rel: string): { ok: false; error: string } | number => {
      try {
        const st = lstatSync(join(root, rel));
        sizes.set(rel, st.size);
        // Um rastreado alterado vai para a worktree e para o banco de objetos como o git o cria (0666/0777 menos o
        // umask): os bytes locais de um arquivo mais fechado que isso ficariam abertos.
        // A cópia fica na worktree, só do dono; o blob vai para o banco de objetos, que pode ser mais aberto.
        // o texto de um link também vira blob; lê-lo só depende das pastas acima
        if (mask !== null && (st.isFile() || st.isSymbolicLink())) {
          if ("error" in access!) return { ok: false, error: access!.error };
          if (objectExposes({ read: reachableRead(root, rel, { mode: st.isFile() ? st.mode : 0o644, gid: st.gid }, access!.outside), gid: st.gid }, access!)) return { ok: false, error: `o banco de objetos do git deixaria ${rel} legível além do arquivo de agora (umask ou core.sharedRepository); o snapshot é recusado` };
        }
        return st.isFile() && st.nlink > 1 ? { ok: false, error: `arquivo com mais de um link (hard link) no checkout: ${rel}; o snapshot é recusado` } : st.size;
      } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; return 0; }
    };
    for (const rel of paths) {
      const r = hardLinked(rel);
      if (typeof r !== "number") return r;
      copiedBytes += r;
    }
    if (copiedBytes > opts.maxBytes) return { ok: false, error: `snapshot de ${copiedBytes} bytes excede limits.maxSnapshotBytes (${opts.maxBytes})` };
    // A clean, committed request already exists in the fresh checkout. Stage its
    // removal in the private snapshot so later patches compare against that baseline.
    if (excluded.size) {
      const removed = git(wt, ["rm", "--ignore-unmatch", "--", ...[...excluded].map(rel => `:(literal)${rel}`)]);
      if (!removed.ok) return { ok: false, error: removed.stderr };
    }
    const excludes = [".duo", ...excluded, ...trackedFiles.filter((rel) => !allowed(rel))].map((rel) => `:(exclude,literal)${rel}`);
    // Diff só da lista permitida já enumerada: um arquivo negado que mude depois da enumeração nunca entra.
    // Bytes do começo ao fim: converter para string trocaria conteúdo que não é UTF-8 por U+FFFD.
    const chunks: Buffer[] = [];
    const deferredLinks: string[] = [];
    const refuseLinks = (bad: string[]) => {
      // a worktree recusada nunca guarda a porta; só apaga com o pai real dentro da worktree
      const wtReal = realpathSync(wt);
      for (const rel of bad) {
        try { const r = relative(wtReal, realpathSync(dirname(join(wt, rel)))); if (!r.startsWith("..") && !isAbsolute(r)) rmSync(join(wt, rel), { force: true }); }
        catch { /* sem pai: nada a apagar */ }
      }
      return { ok: false as const, error: `snapshot recusado: link simbólico rastreado que sai do projeto, aponta para diretório ou para caminho negado (${bad.join(", ")})` };
    };
    // Lotes de até 200 caminhos e, no Windows, cabendo na linha de comando (32.767 caracteres, com as exclusões).
    let diffBytes = 0;
    for (let i = 0; i < allowedTracked.length;) {
      // Relido por lote: cada git relê a config, e as anulações de filtro têm de cobrir a config da hora.
      const args = [...noHooks(root), "diff", baseCommit, "--binary", "--no-color", "--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--"];
      // aspas e espaço por argumento; margem para o escape de aspas internas
      const budget = process.platform === "win32" ? 32_000 - [gitBin(), ...args, ...excludes].reduce((n, a) => n + a.length + 3, 0) : Infinity;
      const batch: string[] = [];
      for (let size = 0; i < allowedTracked.length && batch.length < 200; i++) {
        const arg = `:(literal)${allowedTracked[i]}`;
        if (size + arg.length + 3 > budget) break;
        batch.push(arg); size += arg.length + 3;
      }
      if (!batch.length) return { ok: false, error: `snapshot recusado: o caminho ${allowedTracked[i]} não cabe na linha de comando do Windows com as exclusões e a config atuais` };
      const diff = spawnSync(gitBin(), [...args, ...batch, ...excludes], {
        cwd: root, env: gitEnv(), encoding: "buffer", timeout: 60_000, maxBuffer: Math.max(4 * 1024 * 1024, opts.maxBytes * 4), windowsHide: true,
      });
      if (diff.status !== 0 || diff.error) return { ok: false, error: diff.error?.message ?? diff.stderr.toString("utf8") };
      chunks.push(diff.stdout);
      // Teto somado dos lotes (o mesmo de um diff só): remoções contam o texto antigo, que a cota de cópia não vê.
      diffBytes += diff.stdout.length;
      if (diffBytes > Math.max(4 * 1024 * 1024, opts.maxBytes * 4)) return { ok: false, error: "snapshot recusado: o diff das alterações locais passa do limite" };
    }
    const patch = Buffer.concat(chunks);
    if (patch.length) {
      // Pathspec literal ainda casa descendentes (ex.: `config` virou diretório com `config/.env` negado):
      // confere cada caminho que o patch traz antes de aplicar qualquer coisa.
      const listed = spawnSync(gitBin(), [...noHooks(wt), "apply", "--whitespace=nowarn", "--numstat", "-z", "-"], { cwd: wt, env: gitEnv(), input: patch, encoding: "buffer", timeout: 60_000, windowsHide: true });
      if (listed.status !== 0 || listed.error) return { ok: false, error: listed.error?.message ?? listed.stderr.toString("utf8") };
      // Nomes em UTF-8 estrito também aqui: um descendente novo com byte inválido seria conferido com outro nome.
      const entries = zNames({ stdoutBytes: listed.stdout, stdout: "" });
      if ("bad" in entries) return { ok: false, error: `nome de arquivo que não é UTF-8 válido: ${entries.bad}` };
      const emitted = entries.names.map((entry) => entry.split("\t").slice(2).join("\t"));
      const forbidden = emitted.filter((rel) => !allowed(rel));
      if (forbidden.length) return { ok: false, error: `snapshot recusado: o diff traria caminhos negados ou de .duo/ (${forbidden.length})` };
      // pathspec literal casa descendentes não enumerados (arquivo que virou pasta): também passam pelos filtros
      const known = new Set(paths);
      const unseen = emitted.filter((rel) => !known.has(rel) && known.add(rel));
      paths.push(...unseen);
      for (const rel of unseen) { const r = hardLinked(rel); if (typeof r !== "number") return r; }
      // O commit-base não muda: na segunda passada ele só confere os caminhos novos.
      const emittedFiltered = filtered(root, paths) ?? (unseen.length ? filtered(root, unseen, false, baseCommit) : null);
      if (emittedFiltered) return emittedFiltered;
      // Só a árvore de trabalho por enquanto: nada entra no banco de objetos compartilhado antes da conferência de
      // filtros da worktree; o índice (arquivos forçados, gitlinks) vem depois com `apply --cached`.
      // Sem o índice, o git compara o tipo pelo disco: link rastreado com core.symlinks=false é arquivo comum e daria
      // "wrong type". Com fileMode=false, arquivo comum assume o modo antigo do patch (o conteúdo continua conferido).
      const applied = spawnSync(gitBin(), [...noHooks(wt), "-c", "core.fileMode=false", "apply", "--whitespace=nowarn", "--binary", "-"], { cwd: wt, env: gitEnv(), input: patch, encoding: "utf8", timeout: 60_000, windowsHide: true });
      if (applied.status !== 0 || applied.error) return { ok: false, error: applied.error?.message ?? applied.stderr };
      // Saída 0 não prova o diff inteiro: uma exclusão que o git não conseguiu fazer (arquivo aberto no Windows,
      // imutável) só gera aviso, e o `add -A` devolveria ao snapshot um arquivo que o usuário apagou.
      const whole = spawnSync(gitBin(), [...noHooks(wt), "-c", "core.fileMode=false", "apply", "-R", "--check", "--whitespace=nowarn", "-"], { cwd: wt, env: gitEnv(), input: patch, encoding: "utf8", timeout: 60_000, windowsHide: true });
      if (whole.status !== 0 || whole.error) return { ok: false, error: `snapshot recusado: o git apply terminou sem aplicar o diff inteiro na worktree (${(whole.error?.message ?? whole.stderr).trim().slice(0, 400)})` };
      // Link rastreado (ex.: `git add` de um link novo) segue as regras dos não rastreados. Confere o que o patch
      // gravou na worktree (privada), não o projeto, que pode mudar entre o diff e a conferência; e antes de copiar
      // qualquer não rastreado, para nada ser escrito através de um link inseguro.
      // Inseguro recusa o snapshot inteiro (nunca omite um caminho do diff).
      const wtReal = realpathSync(wt);
      const insideWt = (rel: string) => { const r = relative(wtReal, realpathSync(dirname(join(wt, rel)))); return !r.startsWith("..") && !isAbsolute(r); };
      // Link cujo alvo é um não rastreado ainda não copiado: confere de novo depois da cópia.
      const newSet = new Set(newFiles);
      const pendingTarget = (rel: string) => { const raw = readlinkSync(join(wt, rel)); return !isAbsolute(raw) && newSet.has(normalize(join(dirname(rel), raw)).split(sep).join("/")); };
      const badLinks = emitted.filter((rel) => {
        try {
          if (!insideWt(rel)) return true;
          if (!lstatSync(join(wt, rel)).isSymbolicLink() || !unsafeLink(wt, rel, allowed)) return false;
          if (pendingTarget(rel)) { deferredLinks.push(rel); return false; }
          return true;
        } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === "ENOENT" || code === "ENOTDIR") return false; throw error; } // ENOTDIR: a pasta-mãe virou arquivo
      });
      if (badLinks.length) return refuseLinks(badLinks);
    }
    const buf = Buffer.allocUnsafe(1 << 20); // um buffer só para todas as cópias (síncronas)
    for (const rel of newFiles) {
      const src = join(root, rel), dest = join(wt, rel);
      mkdirSync(dirname(dest), { recursive: true });
      const parent = relative(realpathSync(wt), realpathSync(dirname(dest)));
      if (parent.startsWith("..") || isAbsolute(parent)) return { ok: false, error: `snapshot fora da worktree: ${rel}` };
      if (lstatSync(src).isSymbolicLink()) {
        if (unsafeLink(root, rel, allowed)) continue;
        const raw = readlinkSync(src);
        // Windows sem modo desenvolvedor exige admin para symlink: bloqueia com diagnóstico, nunca omite o link
        // (a cópia ficaria diferente do projeto) nem copia o alvo no lugar.
        try { symlinkSync(raw, dest); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          return { ok: false, error: code === "EPERM" ? `criar o link simbólico ${rel} na worktree exige privilégio (no Windows: modo desenvolvedor ou administrador)` : (error as Error).message };
        }
        const inWt = relative(realpathSync(wt), resolve(dirname(dest), raw));
        if (inWt.startsWith("..") || isAbsolute(inWt)) { rmSync(dest, { force: true }); continue; }
      } else {
        // Lê pelo descritor já conferido: o arquivo copiado é o mesmo cujo número de links foi visto (sem seguir link).
        const fd = openSync(src, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.nlink > 1) return { ok: false, error: `arquivo com mais de um link (hard link) no checkout: ${rel}; o snapshot é recusado` };
          // Em blocos e no máximo o tamanho já contado no limite: arquivo que cresceu depois da contagem recusa.
          // nunca escreve através de um link já presente; privada até o fim (uma cópia parcial não fica legível)
          const out = openSync(dest, "wx", 0o600);
          try {
            const limit = sizes.get(rel) ?? 0;
            for (let total = 0, n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
              total += n;
              if (total > limit) return { ok: false, error: `arquivo mudou durante o snapshot: ${rel}; o snapshot é recusado` };
              for (let off = 0; off < n;) off += writeSync(out, buf, off, n - off); // escrita curta continua, nunca trunca
            }
            fchmodSync(out, st.mode & 0o777);
          } finally { closeSync(out); }
        } finally { closeSync(fd); }
      }
    }
    const lateBad = deferredLinks.filter((rel) => unsafeLink(wt, rel, allowed));
    if (lateBad.length) return refuseLinks(lateBad);
    const destFiltered = filtered(wt, paths, true);
    if (destFiltered) return destFiltered;
    if (patch.length) {
      const indexed = spawnSync(gitBin(), [...noHooks(wt), "apply", "--cached", "--whitespace=nowarn", "--binary", "-"], { cwd: wt, env: gitEnv(), input: patch, encoding: "utf8", timeout: 60_000, windowsHide: true });
      if (indexed.status !== 0 || indexed.error) return { ok: false, error: indexed.error?.message ?? indexed.stderr };
    }
    const add = git(wt, ["add", "-A", "--", ".", ...excludes]);
    if (!add.ok) return { ok: false, error: add.stderr };
    const changed = git(wt, ["diff", "--cached", "--name-only", "-z"]);
    if (!changed.ok) return { ok: false, error: changed.stderr };
    if (!changed.stdout) return { ok: true, snapshot: null, copiedBytes };
    const commit = git(wt, ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "commit", "--no-verify", "-q", "-m", "duo: snapshot"]);
    if (!commit.ok) return { ok: false, error: commit.stderr };
    return { ok: true, snapshot: headCommit(wt), copiedBytes };
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}

export function linkIntoWorktree(root: string, wt: string, rels: string[], excludePaths: readonly string[] = []): { linked: string[]; failed: string[] } {
  const linked: string[] = [], failed: string[] = [];
  for (const rel of rels) {
    if (!normalizeRel(rel) || rel === "." || rel === ".duo" || rel.startsWith(".duo/")) { failed.push(rel); continue; }
    const src = join(root, rel), dest = join(wt, rel);
    if (!existsSync(src) || existsSync(dest)) continue;
    try {
      const target = realpathSync(src), inside = relative(realpathSync(root), target);
      const targetRel = inside.split(sep).join("/");
      if (excludePaths.some(path => !targetRel || path === targetRel || path.startsWith(targetRel + "/"))) continue;
      if (inside.startsWith("..") || isAbsolute(inside)) throw new Error("link fora do projeto");
      mkdirSync(dirname(dest), { recursive: true });
      const parent = relative(realpathSync(wt), realpathSync(dirname(dest)));
      if (parent.startsWith("..") || isAbsolute(parent)) throw new Error("link fora da worktree");
      symlinkSync(target, dest, process.platform === "win32" && lstatSync(target).isDirectory() ? "junction" : undefined);
      linked.push(rel);
    } catch { failed.push(rel); }
  }
  return { linked, failed };
}

/** Patch das mudanças do worktree descartável (o índice alterado é o do worktree, não o do usuário). */
/**
 * Pastas que o destino de um link em `rel` atravessa, relativas à raiz (com "/"), pelo texto; null quando ele é
 * absoluto, sai da raiz ou aponta para ela. O texto vale porque nenhuma delas pode ser link (conferido depois).
 */
function linkComponents(rel: string, dest: string): string[] | null {
  // Com core.symlinks=false o destino é um arquivo comum, sem o limite do sistema: longo demais, nem é dividido.
  if (!dest || dest.length > 4096 || /[\0\uFFFD]/.test(dest) || isAbsolute(dest) || winPath.isAbsolute(dest) || /^[\\/]/.test(dest) || /^[A-Za-z]:/.test(dest)) return null;
  // ^ "D:x" no Windows é relativo à pasta atual da unidade D, não à do link
  const split = (p: string) => p.split(process.platform === "win32" ? /[\\/]/ : "/");
  const parts: string[] = [], out: string[] = [];
  for (const seg of [...split(rel).slice(0, -1), ...split(dest)]) {
    if (!seg || seg === ".") continue;
    if (seg === "..") { if (!parts.length) return null; parts.pop(); continue; }
    parts.push(seg);
    out.push(parts.join("/"));
  }
  return parts.length ? out : null;
}

/** Nenhum componente é link no disco desta raiz (ausente vale: o apply cria ali uma pasta ou arquivo comum)? */
/** O patch cria ou altera um link simbólico? (novo, troca de modo ou só de destino: o cabeçalho index leva o modo) */
export function patchTouchesLink(patch: Buffer): boolean {
  return /^(?:new (?:file )?mode 120000|index [0-9a-f]+\.\.[0-9a-f]+ 120000)$/m.test(patch.toString("latin1"));
}

export function componentsAreReal(root: string, comps: string[]): boolean {
  try {
    const top = realpathSync.native(root);
    return comps.every((c) => {
      try { return !lstatSync(join(top, ...c.split("/"))).isSymbolicLink(); }
      catch (error) { return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""); }
    });
  } catch { return false; }
}

export function worktreePatch(wt: string, base: string, exclude: string[] = [], checkout?: string, head?: string): { ok: boolean; patch: string; patchBytes?: Buffer; files: string[]; error?: string; linkComponents?: string[] } {
  const paths = ["--", ".", ...exclude.map((rel) => `:(exclude,literal)${rel}`)];
  // Antes do primeiro `git add`: arquivo alterado ou novo com filtro do git nunca entra cru no banco de objetos.
  const tracked = git(wt, ["diff", "--name-only", "--no-renames", "-z", base, ...paths]);
  const untracked = git(wt, ["ls-files", "--others", "--exclude-standard", "-z", ...paths]);
  // O índice guarda o que uma verificação anterior indexou: um arquivo indexado e depois apagado só aparece aqui.
  const staged = git(wt, ["diff", "--cached", "--name-only", "--no-renames", "-z", base, ...paths]);
  if (!tracked.ok || !untracked.ok || !staged.ok) return { ok: false, patch: "", files: [], error: tracked.stderr || untracked.stderr || staged.stderr };
  const listed = [zNames(tracked), zNames(untracked), zNames(staged)];
  for (const l of listed) if ("bad" in l) return { ok: false, patch: "", files: [], error: `nome de arquivo que não é UTF-8 válido: ${l.bad}; o patch não é gerado` };
  const touched = [...new Set(listed.flatMap((l) => ("names" in l ? l.names : [])))];
  // Filtro só importa para o que tem bytes a gravar: caminho apagado ou que virou pasta (inclusive um indexado antes)
  // vira só remoção no índice, sem o git reler o disco; os filhos da pasta vêm na lista dos não rastreados.
  const present: string[] = [], gone: string[] = [], dirs: string[] = [];
  for (const rel of touched) {
    // submódulo (pasta com .git) é gitlink: o git add o indexa como tal e o duo apply o recusa; não é remoção
    try { (lstatSync(join(wt, rel)).isDirectory() && !existsSync(join(wt, rel, ".git")) ? dirs : present).push(rel); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; gone.push(rel); }
  }
  // Pasta sem .git ainda pode ser gitlink no índice (submódulo não clonado): continua gitlink, nunca remoção.
  if (dirs.length) {
    // Em lotes de até ~16 mil caracteres: no Windows a linha de comando inteira tem limite de 32 mil.
    const want = new Set(dirs), gitlinks = new Set<string>();
    for (let i = 0; i < dirs.length;) {
      const batch: string[] = [];
      for (let size = 0; i < dirs.length && (!batch.length || size + dirs[i]!.length < 16_000); i++) { batch.push(`:(literal)${dirs[i]}`); size += dirs[i]!.length + 12; }
      const stage = git(wt, ["ls-files", "--stage", "-z", "--", ...batch]);
      if (!stage.ok) return { ok: false, patch: "", files: [], error: stage.stderr };
      for (const e of stage.stdout.split("\0")) { const m = /^160000 [0-9a-f]+ \d\t([\s\S]*)$/.exec(e); if (m && want.has(m[1]!)) gitlinks.add(m[1]!); }
    }
    for (const rel of dirs) (gitlinks.has(rel) ? present : gone).push(rel);
  }
  // Na recusa, files ainda lista o que mudou: a retomada mostra ao executor as edições parciais.
  // O checkout do usuário também: um .gitattributes ignorado lá (fora do snapshot) ainda pede filtro para o caminho.
  // E o HEAD do projeto, quando o snapshot difere dele: uma regra tirada só no snapshot ainda vale no commit.
  // E o índice vivo do checkout: uma regra só staged lá (o disco sem ela) não aparece nas outras consultas.
  for (const [cwd, worktreeOnly, baseTree, cached] of [[wt, false], [wt, true], [wt, false, base], ...(head && head !== base ? [[wt, false, head]] : []), ...(checkout ? [[checkout, false], [checkout, false, undefined, true]] : [])] as [string, boolean, string?, boolean?][]) {
    const hit = gitFilterHit(cwd, present, worktreeOnly, baseTree, cached);
    if (hit) return { ok: false, patch: "", files: touched, error: "error" in hit ? hit.error : `arquivo com filtro do git (filter=${hit.filter}) alterado pelo executor: ${hit.path}; o patch não é gerado` };
  }
  // Hard link na worktree: o conteúdo é o de outro arquivo (talvez de fora); nunca entra no patch nem no banco de objetos.
  for (const rel of present) {
    try {
      const s = lstatSync(join(wt, rel));
      if (s.isFile() && s.nlink > 1) return { ok: false, patch: "", files: touched, error: `arquivo com mais de um link (hard link) na worktree: ${rel}; o patch não é gerado` };
    }
    // ENOTDIR: a pasta virou arquivo e os filhos dela são remoções
    catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") throw error; }
  }
  // Só os caminhos conferidos entram no índice: arquivo que aparecer depois da conferência fica de fora.
  const removed = gone.length
    ? git(wt, ["update-index", "--force-remove", "-z", "--stdin"], 60_000, Buffer.from(gone.join("\0") + "\0", "utf8"))
    : { ok: true, stderr: "" };
  const add = removed.ok && present.length
    ? git(wt, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], 60_000, Buffer.from(present.map((rel) => `:(literal)${rel}`).join("\0") + "\0", "utf8"))
    : removed;
  if (!add.ok) return { ok: false, patch: "", files: [], error: add.stderr };
  // Uma leitura só do índice: a lista conferida e o patch saem da mesma árvore, nunca de dois estados.
  const tree = git(wt, ["write-tree"]);
  if (!tree.ok) return { ok: false, patch: "", files: [], error: tree.stderr };
  // Link simbólico novo ou alterado: o destino é o blob da árvore do patch (com core.symlinks=false o link é um arquivo
  // comum no disco, e o modo 120000 continua no índice) e vira link no checkout do usuário. Absoluto, ou saindo da
  // árvore pelo texto ou por um link no caminho, ele levaria um caminho autorizado para fora dela.
  const raw = git(wt, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, tree.stdout.trim(), ...paths]);
  if (!raw.ok) return { ok: false, patch: "", files: [], error: raw.stderr };
  const fields = raw.stdout.split("\0");
  const links: { rel: string; comps: string[] }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) /.exec(fields[i]!);
    if (m?.[1] !== "120000") continue;
    const rel = fields[i + 1]!;
    const blob = git(wt, ["cat-file", "blob", m[2]!]);
    if (!blob.ok) return { ok: false, patch: "", files: touched, error: `não foi possível ler o destino do link ${rel}: ${blob.stderr}` };
    const comps = linkComponents(rel, blob.stdout);
    if (!comps) return { ok: false, patch: "", files: touched, error: `link simbólico que aponta para fora da worktree: ${rel}; o patch não é gerado` };
    links.push({ rel, comps });
  }
  if (links.length) {
    // Só os componentes atravessados, na árvore do patch (a árvore inteira não cabe na saída em repositórios grandes):
    // um link ali que no disco é arquivo comum (core.symlinks=false) ou que o patch troca não tem destino provado.
    // Uma consulta por profundidade: com uma pasta e um caminho dentro dela juntos, o ls-tree lista a pasta inteira.
    const wanted = [...new Set(links.flatMap((l) => l.comps))], treeLinks = new Set<string>();
    const byDepth = new Map<number, string[]>();
    for (const c of wanted) {
      const depth = c.split("/").length;
      const level = byDepth.get(depth);
      if (level) level.push(c);
      else byDepth.set(depth, [c]);
    }
    for (const level of byDepth.values()) {
      for (let i = 0; i < level.length;) {
        const batch: string[] = [];
        for (let size = 0; i < level.length && (!batch.length || size + level[i]!.length < 16_000); i++) { batch.push(level[i]!); size += level[i]!.length + 1; }
        const ls = git(wt, ["ls-tree", "-z", "--full-tree", tree.stdout.trim(), "--", ...batch]);
        if (!ls.ok) return { ok: false, patch: "", files: touched, error: `não foi possível ler a árvore do patch: ${ls.stderr}` };
        for (const e of ls.stdout.split("\0")) if (e.startsWith("120000 ")) treeLinks.add(e.slice(e.indexOf("\t") + 1));
      }
    }
    // Também no checkout que recebe o patch: uma pasta ignorada pode existir só lá, como link para fora.
    for (const { rel, comps } of links) {
      if (comps.some((c) => treeLinks.has(c)) || [wt, ...(checkout ? [checkout] : [])].some((root) => !componentsAreReal(root, comps))) {
        return { ok: false, patch: "", files: touched, error: `link simbólico que aponta para fora da worktree: ${rel}; o patch não é gerado` };
      }
    }
  }
  const names = git(wt, ["diff", "--name-only", "--no-renames", "-z", base, tree.stdout.trim(), ...paths]);
  const patch = git(wt, ["diff", "--binary", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", base, tree.stdout.trim(), ...paths]);
  if (!names.ok || !patch.ok) return { ok: false, patch: "", files: [], error: names.stderr || patch.stderr };
  // patchBytes é o patch fiel (gravar, conferir digest, aplicar); patch é a mesma saída em texto, só para leitura.
  // linkComponents: pastas que os destinos dos links atravessam; o apply confere de novo no checkout daquela hora.
  return { ok: true, patch: patch.stdout, patchBytes: patch.stdoutBytes ?? Buffer.from(patch.stdout, "utf8"), files: names.stdout.split("\0").filter(Boolean), linkComponents: [...new Set(links.flatMap((l) => l.comps))] };
}
