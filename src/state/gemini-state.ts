// Estado nativo do executor Gemini: um HOME privado por cadeia, fora do projeto e do .duo/.
// O agy grava conversas, logs e cache ali (verificado: o ~/.gemini do usuário fica intacto). Só
// Library/Keychains aponta para o real, que é onde está o login da assinatura.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { renameWithRetry, withFileLock } from "./store.js";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { childEnv } from "../permissions/auth.js";

export type ChainClass = "active" | "resumable" | "terminal" | "orphan";

function realHome(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? homedir();
}

function writeOnce(path: string, data: string): void {
  try { writeFileSync(path, data, { mode: 0o600, flag: "wx" }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
}

/** join com o separador do próprio caminho: C:\... usa o do Windows; o resto, o nativo. */
const joinFor = (base: string, ...parts: string[]): string => (/^[A-Za-z]:[\\/]/.test(base) ? win32.join(base, ...parts) : join(base, ...parts));

/** Base confiável do estado no Windows (o LOCALAPPDATA do dono, validado). Só caminho local totalmente qualificado:
 * C:\x e C:/x valem; C:x (relativo à unidade), vazio e relativo não. Fora de um Windows real (simulação nos testes)
 * também vale um caminho POSIX absoluto. */
function resolveWin32StateBase(env: NodeJS.ProcessEnv): string | null {
  const ok = (p: string | undefined): p is string => !!p && (/^[A-Za-z]:[\\/]/.test(p) || (process.platform !== "win32" && p.startsWith("/")));
  return ok(env.LOCALAPPDATA) ? env.LOCALAPPDATA : ok(env.USERPROFILE) ? joinFor(env.USERPROFILE, "AppData", "Local") : null;
}

function win32StateBase(env: NodeJS.ProcessEnv): string {
  const base = resolveWin32StateBase(env);
  if (!base) throw new Error("LOCALAPPDATA/USERPROFILE ausente ou relativo: estado privado do gemini sem lugar seguro");
  return base;
}

export function geminiStateRoot(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return joinFor(win32StateBase(env), "duo", "gemini-state");
  return platform === "darwin"
    ? join(realHome(env), "Library", "Application Support", "duo", "gemini-state")
    : join(env.XDG_STATE_HOME ?? join(realHome(env), ".local", "state"), "duo", "gemini-state");
}

export function chainStateDir(projectRoot: string, chainId: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, create = true): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(chainId)) throw new Error(`chainId inválido: ${chainId}`);
  const hash = createHash("sha256").update(projectRoot).digest("hex").slice(0, 12);
  let dir: string;
  if (platform === "win32") {
    // Windows: cada nível desde o LOCALAPPDATA conferido antes de escrever (nada de owner.json num destino redirecionado).
    const { base, parts } = win32StateChain(env);
    dir = safeDirChain(base, [...parts, hash, chainId], create);
  } else {
    // A raiz (sob o perfil do dono) é confiável; a pasta do projeto e a da cadeia são conferidas como no Windows.
    const root = geminiStateRoot(env, platform);
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    dir = safeDirChain(root, [hash, chainId], create);
  }
  if (!create) return dir; // só confere o caminho (sem criar pasta nem owner.json)
  const owner = join(dir, "owner.json");
  // "wx": dois processos criando a mesma cadeia ao mesmo tempo; o segundo encontra o arquivo e segue.
  if (!existsSync(owner)) writeOnce(owner, `${JSON.stringify({ projectRoot, chainId, createdAt: new Date().toISOString() })}\n`);
  return dir;
}

/** Arquivo comum lido por um só descritor, sem seguir link nem bloquear (FIFO), até max bytes; outro tipo, maior
 * que max ou ausente: null. */
export function readRegularBounded(path: string, max: number): string | null {
  // A entrada primeiro (no Windows O_NOFOLLOW é 0): link, junção ou hard link recusados; o descritor tem de ser ela.
  let entry;
  try { entry = lstatSync(path, { bigint: true }); } catch { return null; }
  if (!entry.isFile() || entry.nlink > 1) return null;
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    // No descritor também: hard link criado entre o lstat e o open é recusado.
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink > 1n || st.size > BigInt(max) || st.dev !== entry.dev || st.ino !== entry.ino) return null;
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (let r; n <= max && (r = readSync(fd, buf, n, max + 1 - n, n)) > 0;) n += r; // leitura curta: até o fim
    return n > max ? null : buf.subarray(0, n).toString("utf8");
  } catch { return null; } finally { closeSync(fd); }
}

/** Grava trocando a entrada da pasta (arquivo novo + rename), sem nunca abrir o alvo de um link que ocupe o nome. */
export function replaceFile(path: string, data: string, mode = 0o600): void {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { flag: "wx", mode });
  try { renameWithRetry(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; } // leitor passageiro do Windows (antivírus, indexador)
}

/** Pasta dentro do estado privado, criada e conferida componente a componente: numa cadeia retomada, um componente
 * trocado por link ou junção levaria o perfil "privado" a dados reais (a validação da cadeia para na pasta dela). */
export function privateDir(base: string, ...parts: string[]): string {
  return safeDirChain(base, parts, true);
}

export function createPrivateHome(chainDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { home: string } {
  const home = privateDir(chainDir, "home");
  if (platform === "win32") {
    // Windows: o login fica no Gerenciador de Credenciais (fatos da Fase 0), nada a ligar; só as pastas do perfil.
    privateDir(home, "AppData", "Roaming");
    privateDir(home, "AppData", "Local");
  } else linkKeychains(home, env);
  seedConfig(home);
  assertPrivateTree(home, platform);
  return { home };
}

/** Retomada: a árvore do perfil privado (conversas, cache, logs) não pode levar para fora dele. Link ou junção só
 * se for o do Keychain no macOS ou um link relativo sem ".." (o agy cria cli.log -> log/cli-*.log no macOS). Arquivo
 * com hard link (o lstat o vê como arquivo comum) recusa, salvo no Windows o par da rotação de log do agy. */
function assertPrivateTree(home: string, platform: NodeJS.Platform): void {
  const keychains = platform === "win32" ? null : join(home, "Library", "Keychains");
  let budget = 50_000;
  const links: HardLinkSeen[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir)) {
      if (--budget < 0) throw new Error("perfil privado do gemini grande demais para conferir");
      const p = join(dir, n);
      const st = lstatSync(p, { bigint: true });
      if (st.isSymbolicLink()) {
        if (p === keychains) continue;
        const to = readlinkSync(p);
        // No Windows "C:x" é relativo à pasta atual da unidade (o win32.isAbsolute não o vê): qualquer unidade recusa.
        // No macOS é um nome comum, relativo à pasta do link.
        const driveRel = platform === "win32" && /^[A-Za-z]:|^[\\/]/.test(to);
        if (!isAbsolute(to) && !win32.isAbsolute(to) && !driveRel && !to.split(/[\\/]/).includes("..")) continue;
        throw new Error(`pasta de estado do gemini redirecionada (link em ${n})`);
      }
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && st.nlink > 1n) links.push({ path: p, key: `${st.dev}:${st.ino}`, nlink: st.nlink });
    }
  };
  walk(home);
  const bad = hardLinkRefused(home, platform, links);
  if (bad) throw new Error(`pasta de estado do gemini redirecionada (hard link em ${bad})`);
}

export type HardLinkSeen = { path: string; key: string; nlink: bigint };

/** Nome do primeiro hard link recusado no perfil privado, ou null. Só um é aceito: no Windows, o agy liga
 * .gemini/antigravity-cli/cli.log ao log/cli-*.log da mesma pasta (rotação de log). O par precisa ter exatamente
 * esses dois nomes distintos com nlink 2, e um novo lstat de cada um, depois da varredura, tem de achar o mesmo
 * arquivo com nlink 2 (uma renomeação ou um nome novo durante a varredura recusa). No macOS (o agy usa link
 * simbólico) e para qualquer outro arquivo, hard link recusa: um alias gravável de um log do gate furaria o perfil. */
export function hardLinkRefused(home: string, platform: NodeJS.Platform, links: readonly HardLinkSeen[],
  stat: (p: string) => { isFile(): boolean; dev: bigint; ino: bigint; nlink: bigint } = (p) => lstatSync(p, { bigint: true })): string | null {
  if (!links.length) return null;
  if (platform !== "win32") return basename(links[0]!.path);
  const dir = join(home, ".gemini", "antigravity-cli"), cli = join(dir, "cli.log");
  // cli.log é um só: o único par aceitável tem exatamente duas observações, uma delas o cli.log. O erro cita o
  // primeiro nome fora do par permitido (apagar um log legítimo não resolveria a recusa).
  const rotation = (p: string) => p === cli || (dirname(p) === join(dir, "log") && /^cli-[^\\/]*\.log$/.test(basename(p)));
  const name = basename((links.find((l) => !rotation(l.path)) ?? links[0]!).path);
  if (links.length !== 2) return name;
  const [x, y] = links as [HardLinkSeen, HardLinkSeen];
  const other = x.path === cli ? y.path : y.path === cli ? x.path : null;
  if (!other || other === cli || x.key !== y.key || x.nlink !== 2n || y.nlink !== 2n) return name;
  if (!rotation(other)) return name;
  for (const p of [cli, other]) {
    try {
      const st = stat(p);
      if (!st.isFile() || `${st.dev}:${st.ino}` !== x.key || st.nlink !== 2n) return name;
    } catch { return name; }
  }
  return null;
}

function linkKeychains(home: string, env: NodeJS.ProcessEnv): void {
  const kc = join(privateDir(home, "Library"), "Keychains");
  const target = join(realHome(env), "Library", "Keychains");
  // lstat: um link para Keychains inexistente é "quebrado" para existsSync, mas já existe.
  let linked = true;
  try { lstatSync(kc); } catch { linked = false; }
  if (!linked) {
    try { symlinkSync(target, kc); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  // Retomada: só o link para o Keychains do usuário atual (o destino gravado, mesmo quebrado); outro destino recusa.
  const st = lstatSync(kc);
  if (!st.isSymbolicLink() || readlinkSync(kc) !== target) throw new Error("pasta de estado do gemini redirecionada (Library/Keychains não aponta para o Keychain do usuário)");
}

/** Servidor MCP no perfil da cadeia: o agy executaria o comando dele ao carregar a config (o gate só vê chamadas).
 * Conferido na montagem e de novo no limite do spawn. Erro de leitura vira mensagem fixa (sem trecho do arquivo). */
export function assertNoPrivateMcp(home: string): void {
  // Perfil conferido sem criar nada: .gemini e .gemini/config ainda pastas reais da cadeia, config.json presente e
  // comum. ENOENT só vale como "sem MCP" para o próprio mcp_config.json.
  // Ancorado na pasta da cadeia (validada desde a raiz do estado): um home trocado por link também é recusado.
  const cfgDir = safeDirChain(dirname(home), [basename(home), ".gemini", "config"], false);
  const cfg = lstatSync(join(cfgDir, "config.json"));
  if (cfg.isSymbolicLink() || !cfg.isFile() || cfg.nlink > 1) throw new Error("pasta de estado do gemini redirecionada (config.json não é arquivo comum)");
  const file = join(cfgDir, "mcp_config.json");
  let raw: string;
  // Um só descritor, sem seguir link e sem bloquear (um FIFO travaria a ponte segurando a vaga); tipo e tamanho
  // conferidos nele, e a leitura limitada a 64 KiB mesmo que o arquivo cresça.
  const LIMIT = 64 * 1024;
  let fd: number | null = null;
  try {
    // A entrada primeiro, sem seguir link (no Windows O_NOFOLLOW é 0): link, até pendente, é recusado.
    let entry;
    try { entry = lstatSync(file, { bigint: true }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; } // só aqui a ausência vale
    if (!entry.isFile() || entry.nlink > 1n || entry.size > BigInt(LIMIT)) throw new Error("mcp_config.json do perfil privado não é arquivo comum pequeno");
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd, { bigint: true });
    // O arquivo aberto tem de ser a entrada conferida (troca entre o lstat e o open = outro arquivo).
    if (!st.isFile() || st.nlink > 1n || st.dev !== entry.dev || st.ino !== entry.ino) throw new Error("mcp_config.json do perfil privado trocado durante a leitura");
    const buf = Buffer.alloc(LIMIT + 1);
    let n = 0;
    for (let r = -1; r !== 0 && n <= LIMIT;) { r = readSync(fd, buf, n, LIMIT + 1 - n, n); n += r; } // leitura curta: lê até o fim
    if (n > LIMIT) throw new Error("mcp_config.json do perfil privado não é arquivo comum pequeno");
    raw = buf.subarray(0, n).toString("utf8").trim();
  } catch (e) {
    // Depois de a entrada ter sido vista, sumir ou falhar ao abrir bloqueia (não é "sem MCP").
    throw new Error((e as Error).message.startsWith("mcp_config.json") ? (e as Error).message : "mcp_config.json do perfil privado ilegível");
  } finally { if (fd !== null) closeSync(fd); }
  let servers: unknown;
  try { servers = raw ? (JSON.parse(raw) as { mcpServers?: unknown }).mcpServers : undefined; } catch { throw new Error("mcp_config.json do perfil privado inválido"); }
  if (servers && typeof servers === "object" && Object.keys(servers).length) throw new Error("perfil privado do gemini com servidor MCP configurado (mcp_config.json)");
}

function seedConfig(home: string): void {
  const cfgDir = privateDir(home, ".gemini", "config");
  privateDir(home, ".gemini", "antigravity-cli"); // pai dos logs que a checagem de login apaga
  const cfg = join(cfgDir, "config.json");
  // Retomada: o config.json tem de ser arquivo comum desta cadeia; um link levaria o agy a ler outra config.
  // nlink > 1: hard link para uma config de fora (o lstat ainda o vê como arquivo comum).
  for (const name of ["config.json", "mcp_config.json"]) {
    try { const st = lstatSync(join(cfgDir, name)); if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) throw new Error(`pasta de estado do gemini redirecionada (${name} não é arquivo comum)`); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  // O plugin embutido "swarm" vem ligado por padrão num HOME novo (observado no agy 1.5.3).
  if (!existsSync(cfg)) writeOnce(cfg, `${JSON.stringify({ plugins: { swarm: { enabled: false } } }, null, 2)}\n`);
  assertNoPrivateMcp(home); // depois do config.json existir: a mesma checagem do spawn
}

/** O updater embutido do agy regrava o binário compartilhado no meio do uso (e a versão nova fica recusada até a
 * bateria rodar nela): nenhuma chamada do duo dispara a atualização. Só o valor exato "true" é aceito pelo agy. */
export const AGY_NO_AUTO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } as const;

const AGY_INHERITED = /^(AGY_|GOOGLE_|GEMINI_|NODE_OPTIONS$|NODE_V8_COVERAGE$|NODE_COMPILE_CACHE$|NODE_REDIRECT_WARNINGS$)/i;
/** Ambiente de qualquer lançamento do agy: nenhuma variável AGY_/GOOGLE_/GEMINI_ herdada, de qualquer caixa (uma
 * credencial ou endpoint fora da lista fixa de cobrança também levaria o agy à API), nem NODE_OPTIONS (num lançador
 * node, um --require rodaria antes do gate do agy) nem NODE_V8_COVERAGE, NODE_COMPILE_CACHE ou NODE_REDIRECT_WARNINGS
 * (o node do gate gravaria cobertura, cache ou avisos fora do perfil),
 * só o que o duo põe e o updater desligado. NODE_V8_COVERAGE vai vazio, não ausente: sem a chave, o spawn do Node
 * copia a do processo pai para o filho. */
export function agyChildEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): { env: NodeJS.ProcessEnv; removed: string[] } {
  const inherited = Object.keys(base).filter((k) => AGY_INHERITED.test(k));
  const r = childEnv(Object.fromEntries(Object.entries(base).filter(([k]) => !AGY_INHERITED.test(k))), { ...extra, ...AGY_NO_AUTO_UPDATE, NODE_V8_COVERAGE: "" }, platform);
  return { env: r.env, removed: [...new Set([...r.removed, ...inherited])].sort() };
}

/** Ambiente de toda chamada do agy. macOS: HOME e TMPDIR privados (como sempre). Windows: o perfil inteiro, porque lá
 * o agy acha config e estado por USERPROFILE/APPDATA/LOCALAPPDATA e grava temporários em TEMP/TMP. */
export function privateProfileEnv(base: NodeJS.ProcessEnv, profile: { home: string; tmpDir: string }, platform: NodeJS.Platform = process.platform): { env: NodeJS.ProcessEnv; removed: string[] } {
  const { home, tmpDir } = profile;
  if (platform !== "win32") return agyChildEnv(base, { HOME: home, TMPDIR: tmpDir }, platform);
  // Caminhos no estilo do próprio home (C:\... no Windows; POSIX na simulação dos testes): sempre absolutos e reais.
  const drive = /^[A-Za-z]:/.test(home) ? win32.parse(home).root.replace(/\\$/, "") : "";
  return agyChildEnv(base, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: joinFor(home, "AppData", "Roaming"),
    LOCALAPPDATA: joinFor(home, "AppData", "Local"),
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    ...(drive ? { HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) } : {}),
    // O cmd.exe que roda o hook não procura executável na pasta atual (a worktree): o `node` vem só do PATH.
    NoDefaultCurrentDirectoryInExePath: "1",
    ...AGY_NO_AUTO_UPDATE,
  }, "win32");
}

/** Identidade do lançador do agy no disco (alvo real, dispositivo, inode, tamanho, mtime do executável e do script):
 * a versão verificada vale só para o binário que respondeu; uma atualização externa até o spawn muda a identidade. */
export function launcherIdentity(launcher: { command: string; prefixArgs: string[] }): string {
  // O script de entrada pode vir depois de opções (node --no-warnings /x/agy.mjs): entra todo argumento que é arquivo.
  return [launcher.command, ...launcher.prefixArgs].flatMap((f, i) => {
    try { const real = realpathSync.native(f); const st = statSync(real, { bigint: true }); return st.isFile() ? [`${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`] : [`${f}:nao-arquivo`]; } // ctime: troca no mesmo inode que preserva o mtime
    catch { return i === 0 ? [`${f}:-`] : []; }
  }).join("|");
}

/** Lançador do agy para rodar fora da pasta do projeto: só quando o comando é o node, o script (primeiro argumento,
 * relativo e existente) vira absoluto contra a pasta onde o duo resolveu a config. Os demais argumentos ficam
 * literais, iguais aos da execução real. */
export function launcherFor(resolved: { command: string; prefixArgs: string[] }, scriptBase: string = process.cwd(), commandBase: string = process.cwd()): { command: string; prefixArgs: string[] } {
  // Executável achado por uma entrada relativa do PATH (tools\agy.exe): relativo à pasta atual, onde foi achado.
  const command = !isAbsolute(resolved.command) && existsSync(resolve(commandBase, resolved.command)) ? resolve(commandBase, resolved.command) : resolved.command;
  // Script configurado no projeto (["node", "tools/agy.mjs"]): relativo à raiz do projeto, como na execução real.
  const [first, ...rest] = resolved.prefixArgs;
  const isNode = /^node(\.exe)?$/i.test(basename(command));
  // Fixado na raiz do projeto mesmo se faltar: um script ausente nunca troca por outro de mesmo nome noutra pasta.
  if (!isNode || first === undefined || first.startsWith("-") || isAbsolute(first)) return { command, prefixArgs: [...resolved.prefixArgs] };
  return { command, prefixArgs: [resolve(scriptBase, first), ...rest] };
}

/** Config do agy acima de `worktree`: só o nome e a distância na mensagem, não o caminho. */
export function agyConfigProblem(worktree: string, env: NodeJS.ProcessEnv): string | null {
  const above = agyConfigAbove(worktree, { env, platform: "win32" });
  if (!above) return null;
  if (typeof above !== "string") return above.reason;
  const rel = relative(dirname(above), worktree);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return `config do agy acima da worktree (${basename(above)}, caminho físico): remova ou mova o arquivo`;
  const levels = rel.split(/[\\/]/).filter(Boolean).length;
  return `config do agy acima da worktree (${basename(above)}, ${levels} níveis acima): remova ou mova o arquivo`;
}

/** Windows: config do agy na raiz do projeto (que vira a raiz da worktree) ou acima de onde a worktree nasce. O mesmo
 * portão na delegação, no roteamento e no doctor: o projeto que a delegação recusa nunca aparece como pronto. */
export function projectAgyConfigProblem(projectRoot: string, env: NodeJS.ProcessEnv): string | null {
  return agyConfigProblem(join(projectRoot, ".duo", "worktrees", "_"), env);
}

/** Nomes de config que o agy procura em todas as pastas acima da pasta de trabalho (fatos do Windows, Fase 0). */
export const CODEIUM_CONFIG_NAMES = ["codeium.yaml", "codeium.yml", ".codeium.yaml", ".codeium.yml"] as const;

/** Procura acima da pasta lógica, da canônica e do gêmeo que o pacote MSIX enxerga. */
export function agyConfigAbove(startDir: string, opts: {
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; exists?: (p: string) => boolean;
  realpath?: (p: string) => string; list?: (p: string) => string[]; stat?: (p: string) => { isDirectory(): boolean };
} = {}): string | { reason: string } | null {
  const platform = opts.platform ?? process.platform;
  const path = process.platform === "win32" || (platform === "win32" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(startDir)) ? win32 : posix;
  const start = path.resolve(startDir);
  const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
  const stat = opts.stat ?? statSync;
  try {
    // O primeiro portão da delegação (e o roteamento/doctor) olha a futura worktree, que ainda não existe: o caminho
    // físico de um candidato sai da pasta existente mais próxima dele, com o resto do caminho por cima.
    const physicalOf = (p: string): string | null => {
      let existing = p;
      for (;;) {
        try { stat(existing); break; } catch (e) { if (!absent(e)) throw e; }
        const up = path.dirname(existing);
        if (up === existing) break;
        existing = up;
      }
      try { return path.join((opts.realpath ?? realpathSync.native)(existing), path.relative(existing, p)); }
      catch (e) { if (absent(e)) return null; throw e; }
    };
    const physical = physicalOf(start);
    const real = (p: string): string | null => { try { return (opts.realpath ?? realpathSync.native)(p); } catch (e) { if (absent(e)) return null; throw e; } };
    // Pastas conferidas, cada uma e os ancestrais dela: a de cima da worktree, pelo caminho escrito e pelo físico.
    const dirs = new Set([path.dirname(start), ...(physical ? [path.dirname(physical)] : [])]);
    if (platform === "win32") {
      const env = opts.env ?? process.env;
      const local = resolveWin32StateBase(env);
      // LOCALAPPDATA recusado pela política do estado privado (ex.: \\?\D:\Local): o Packages real não foi conferido
      if (env.LOCALAPPDATA && local !== env.LOCALAPPDATA) return { reason: "config do agy inconclusiva: LOCALAPPDATA fora do formato aceito; os gêmeos MSIX não foram conferidos" };
      const twins = new Set<string>();
      // LocalLow não tem variável: a do perfil e a irmã de LOCALAPPDATA (relocado), como a descoberta do drift
      const low = [env.USERPROFILE && path.join(env.USERPROFILE, "AppData", "LocalLow"), local && path.join(path.dirname(local), "LocalLow")];
      for (const [base, kind] of [[local, "Local"], [env.APPDATA, "Roaming"], ...[...new Set(low)].map((b) => [b, "LocalLow"] as const)] as const) {
        if (!local || !base) continue;
        // Toda grafia da worktree (escrita e física) contra toda grafia da base (a do ambiente e a física): uma junção
        // de um lado ou do outro não esconde o caminho relativo que o pacote vê.
        const rels = new Set<string>();
        for (const b of new Set([base, real(base) ?? base])) for (const from of new Set([start, physical ?? start])) {
          const rel = path.relative(b, from);
          if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) rels.add(rel);
        }
        if (!rels.size) continue;
        let packages: string[];
        try { packages = (opts.list ?? readdirSync)(path.join(local, "Packages")); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
          return { reason: `config do agy inconclusiva: não foi possível listar Packages (${(e as NodeJS.ErrnoException).code ?? "erro"})` };
        }
        for (const pkg of packages) for (const rel of rels) {
          // A pasta mais funda do caminho que existe no cache do pacote, até a raiz dele (LocalCache\<kind>, r = "."):
          // ela e o destino físico dela entram; nada abaixo dela é sondado (já se sabe que não existe).
          for (let r = rel; ; r = path.dirname(r)) {
            const twin = path.join(local, "Packages", pkg, "LocalCache", kind, r);
            let isDir = false;
            try { isDir = stat(twin).isDirectory(); } catch (e) { if (!absent(e)) throw e; }
            if (isDir) {
              const full = r === rel; // o gêmeo da própria worktree: dela para cima, como a worktree
              for (const d of new Set([twin, real(twin) ?? twin])) dirs.add(full ? path.dirname(d) : d);
              if (full) twins.add(pkg); // só o gêmeo completo decide de qual pacote é a worktree
              if (twins.size > 1) return { reason: "config do agy inconclusiva: gêmeo em mais de um pacote MSIX" };
              break;
            }
            if (r === ".") break;
          }
        }
      }
    }
    const seen = new Set<string>();
    for (const first of dirs) {
      for (let dir = first; !seen.has(dir); dir = path.dirname(dir)) {
        seen.add(dir);
        for (const name of CODEIUM_CONFIG_NAMES) {
          const file = path.join(dir, name);
          try { if (opts.exists ? opts.exists(file) : lstatSync(file)) return file; }
          catch (e) { if (!absent(e)) throw e; }
        }
      }
    }
    return null;
  } catch (e) { return { reason: `config do agy inconclusiva: falha ao conferir ancestrais (${(e as NodeJS.ErrnoException).code ?? "erro"})` }; }
}

/** Onde nascem os perfis descartáveis das sondas. Windows: dentro da raiz de estado por usuário (%LOCALAPPDATA%), não
 * no TEMP, que pode ser compartilhado e cujas permissões herdadas não são privadas. Outros: o temporário do sistema. */
export function probeRoot(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return tmpdir();
  const root = checkedProbeRoot(env, platform, true);
  sweepProbeDirs(root);
  return root;
}

/**
 * Anda de uma base confiável (o LOCALAPPDATA do dono) pelos componentes `duo`, `gemini-state`, ... um a um: cada um,
 * se existe, tem de ser pasta real (nem link nem junction) filha real da anterior; só então o próximo é criado. Assim
 * nada é criado nem apagado através de um redirecionamento em qualquer nível.
 */
function safeDirChain(base: string, parts: string[], create: boolean): string {
  // A base (LOCALAPPDATA do dono) é confiável: pode ser criada de uma vez se ainda não existe.
  if (create && !existsSync(base)) mkdirSync(base, { recursive: true }); // raiz de unidade (D:\) já existe: sem mkdir
  let cur = base;
  for (const part of parts) {
    const next = joinFor(cur, part);
    let st;
    try { st = lstatSync(next); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw e;
      // Outro processo pode criar no mesmo instante: EEXIST segue para a mesma conferência abaixo.
      try { mkdirSync(next, { mode: 0o700 }); } catch (e2) { if ((e2 as NodeJS.ErrnoException).code !== "EEXIST") throw e2; }
      st = lstatSync(next);
    }
    if (st.isSymbolicLink() || !st.isDirectory() || realpathSync(next) !== join(realpathSync(cur), part)) {
      throw new Error(`pasta de estado do gemini redirecionada (link ou junction): ${part}`);
    }
    cur = next;
  }
  return cur;
}

/** Base confiável e componentes da raiz de estado no Windows (LOCALAPPDATA\duo\gemini-state). */
function win32StateChain(env: NodeJS.ProcessEnv): { base: string; parts: string[] } {
  return { base: win32StateBase(env), parts: ["duo", "gemini-state"] };
}

/** dir é a mesma pasta que ancestor, ou fica dentro dela? Compara identidades do sistema de arquivos subindo de dir. */
function sameOrInside(dir: string, ancestor: string): boolean {
  const id = (p: string) => { const s = statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; };
  const target = id(ancestor);
  let cur = realpathSync(dir);
  for (;;) {
    if (id(cur) === target) return true;
    const up = dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

/** A pasta probes, validada componente a componente desde o LOCALAPPDATA (ver safeDirChain). */
function checkedProbeRoot(env: NodeJS.ProcessEnv, _platform: NodeJS.Platform, create: boolean): string {
  const { base, parts } = win32StateChain(env);
  return safeDirChain(base, [...parts, "probes"], create);
}

/** Remoção com novas tentativas (no Windows um arquivo ainda aberto dá EBUSY/EPERM por um instante). Falha que
 * persiste não troca o resultado da sonda: a pasta fica para a limpeza dos abandonados. */
const RM_RETRY = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

/** Remoção que tenta de novo e nunca lança: o que sobrar fica para sweepStaleAttempts. */
function removeQuietly(dir: string): boolean {
  try { rmSync(dir, RM_RETRY); } catch { /* handle ainda preso (Windows EPERM/EBUSY) */ }
  return !existsSync(dir);
}

export function removeProbeDir(dir: string): boolean {
  const opts = RM_RETRY;
  try {
    // Pasta trocada por link/junction desde a criação: não lista nem apaga nada no destino.
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory() || realpathSync(dir) !== join(realpathSync(dirname(dir)), basename(dir))) return false;
    // O probe.json (dono) sai por último: se algo travar antes, a pasta continua reconhecível para sweepProbeDirs.
    for (const n of readdirSync(dir)) if (n !== "probe.json") rmSync(join(dir, n), opts);
    rmSync(dir, opts);
    return !existsSync(dir);
  } catch { return false; /* fica para sweepProbeDirs */ }
}

/** Perfil descartável de sonda com dono (probe.json com o PID): se a ponte morrer antes do finally, a próxima sonda
 * ou o prune reconhecem a pasta abandonada. */
export function newProbeDir(env: NodeJS.ProcessEnv, prefix: string, platform: NodeJS.Platform = process.platform): string {
  const dir = mkdtempSync(join(probeRoot(env, platform), prefix));
  writeFileSync(join(dir, "probe.json"), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { mode: 0o600 });
  return dir;
}

/** Remove perfis de sonda abandonados: dono morto e mais de 10 min. Sem probe.json legível não toca (pode estar nascendo). */
function isDefinitelyDead(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

export function sweepProbeDirs(root: string, minAgeMs = 10 * 60_000): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return removed; }
  for (const n of names) {
    if (!/^duo-agy-(meta|login|work)-/.test(n)) continue;
    const dir = join(root, n);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      const m = JSON.parse(readFileSync(join(dir, "probe.json"), "utf8")) as { pid?: unknown };
      // Só com dono conhecido e comprovadamente morto (ESRCH); dono inválido ou incerto: deixa.
      if (!isDefinitelyDead(m.pid) || Date.now() - statSync(dir).mtimeMs < minAgeMs) continue;
      // Mesma remoção com o dono por último: se algo travar, a pasta continua reconhecível na próxima varredura.
      if (removeProbeDir(dir)) removed.push(dir);
    } catch { /* sem dono legível: deixa */ }
  }
  return removed;
}

/** Sondas de metadados do agy (versão, ajuda, modelos) com perfil e pasta de trabalho privados e descartáveis: nunca
 * rodam na pasta do projeto nem com o perfil real. No Windows a pasta de trabalho é conferida contra config do agy acima. */
export function withMetadataProfile<T>(base: NodeJS.ProcessEnv, fn: (env: NodeJS.ProcessEnv, cwd: string) => T, platform: NodeJS.Platform = process.platform): T {
  const dir = newProbeDir(base, "duo-agy-meta-", platform);
  try {
    const { home } = createPrivateHome(dir, base, platform);
    const tmp = join(dir, "tmp");
    const work = join(dir, "work");
    mkdirSync(tmp, { mode: 0o700 });
    mkdirSync(work, { mode: 0o700 });
    if (platform === "win32") {
      const found = agyConfigAbove(work, { env: base, platform });
      if (found && typeof found !== "string") throw new Error(found.reason);
      if (found) throw new Error(`config do agy acima da pasta de sondagem (${basename(found)}); remova ou mova o arquivo`);
    }
    return fn(privateProfileEnv(base, { home, tmpDir: tmp }, platform).env, work);
  } finally {
    removeProbeDir(dir);
  }
}

/** Marca de último uso (claim e tentativa): a idade do prune conta a partir dela, não da criação. */
const LAST_USED = "last-used";
function touchLastUsed(chainDir: string): void {
  try { replaceFile(join(chainDir, LAST_USED), `${new Date().toISOString()}\n`); } catch { /* sem marca: vale a criação */ }
}

/** Último uso da cadeia: o mais recente entre a criação (owner.json) e a marca de uso. */
export function lastUsedMs(chainDir: string): number {
  const at = (name: string) => { try { return statSync(join(chainDir, name)).mtimeMs; } catch { return 0; } };
  return Math.max(at("owner.json"), at(LAST_USED));
}

const isAlive = (pid: unknown): boolean => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

function attemptsDir(chainDir: string): string {
  return join(chainDir, "home", "tmp");
}

export function attemptTmpDir(chainDir: string): { path: string; setChildPid(pid: number): void; cleanup(): void } {
  const path = join(privateDir(chainDir, "home", "tmp"), `attempt-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(path, { mode: 0o700 });
  touchLastUsed(chainDir);
  const meta = join(path, "attempt.json");
  const write = (childPid: number | null) => replaceFile(meta, JSON.stringify({ bridgePid: process.pid, childPid }));
  write(null);
  return { path, setChildPid: (pid) => write(pid), cleanup: () => { removeQuietly(path); } };
}

function attemptAlive(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, "attempt.json"), "utf8")) as { bridgePid?: unknown; childPid?: unknown };
    return isAlive(m.bridgePid) || isAlive(m.childPid);
  } catch { return false; }
}

/** Remove tentativas cuja ponte E cujo executor (que roda destacado e pode sobreviver à ponte) já morreram. */
export function sweepStaleAttempts(chainDir: string): string[] {
  // Pasta das tentativas conferida antes de listar ou apagar: uma junção ali levaria a varredura para fora da cadeia.
  if (!existsSync(join(chainDir, "home"))) return [];
  const base = privateDir(chainDir, "home", "tmp");
  const removed: string[] = [];
  for (const name of readdirSync(base)) {
    const dir = join(base, name);
    if (!name.startsWith("attempt-") || attemptAlive(dir)) continue;
    if (removeQuietly(dir)) removed.push(dir);
  }
  return removed;
}

function anyAttemptAlive(chainDir: string): boolean {
  const base = attemptsDir(chainDir);
  return existsSync(base) && readdirSync(base).some((n) => n.startsWith("attempt-") && attemptAlive(join(base, n)));
}

export function listGeminiStates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { dir: string; projectRoot: string; chainId: string; mtimeMs: number }[] {
  const root = geminiStateRoot(env, platform);
  // Só "não existe" (ENOENT) é raiz ausente; acesso negado ou erro de E/S propaga (o prune reporta).
  try { readdirSync(root); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const out: { dir: string; projectRoot: string; chainId: string; mtimeMs: number }[] = [];
  for (const h of readdirSync(root)) {
    const hd = join(root, h);
    // Links nunca são seguidos: nem a pasta do projeto nem a da cadeia.
    if (!lstatSync(hd).isDirectory()) continue;
    for (const c of readdirSync(hd)) {
      const dir = join(hd, c);
      try {
        if (!lstatSync(dir).isDirectory()) continue;
        const o = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8")) as { projectRoot: string; chainId: string };
        out.push({ dir, projectRoot: o.projectRoot, chainId: o.chainId, mtimeMs: lastUsedMs(dir) });
      } catch { /* diretório sem dono legível: ignorado (não é nosso para apagar) */ }
    }
  }
  return out;
}

export function removeChainState(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Caminho esperado do estado de uma cadeia (sem criar nada). */
const CHAIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function projectStateDir(projectRoot: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return join(geminiStateRoot(env, platform), createHash("sha256").update(projectRoot).digest("hex").slice(0, 12));
}

export function chainStatePath(projectRoot: string, chainId: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (!CHAIN_ID.test(chainId) || chainId.includes("..")) throw new Error(`chainId inválido: ${chainId}`);
  return join(projectStateDir(projectRoot, env, platform), chainId);
}

/**
 * Remoção a partir de um caminho guardado (task.geminiStateDir): só apaga se o caminho resolvido for exatamente o
 * esperado para este projeto e esta cadeia dentro da raiz de estado, com owner.json coerente e sem uso ativo.
 */
/**
 * O caminho é exatamente o estado desta cadeia deste projeto? Diretório real (não link), filho direto da pasta canônica
 * do projeto (hash do projectRoot) com o nome da cadeia, e owner.json coerente. Devolve o caminho esperado ou null.
 */
function validChainDir(dir: string, projectRoot: string, chainId: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  try {
    const expected = chainStatePath(projectRoot, chainId, env, platform);
    // Windows: cada nível desde o LOCALAPPDATA sem link/junção (duo ou gemini-state redirecionados apontariam para um backup).
    if (platform === "win32") chainStateDir(projectRoot, chainId, env, platform, false);
    // Nenhum nível pode ser link: nem a cadeia, nem a pasta do projeto (hash), que tem de ser filha real da raiz confiável.
    const projDir = projectStateDir(projectRoot, env, platform);
    if (!lstatSync(projDir).isDirectory() || dirname(realpathSync(projDir)) !== realpathSync(geminiStateRoot(env, platform))) return null;
    if (lstatSync(dir).isSymbolicLink() || lstatSync(expected).isSymbolicLink()) return null;
    const real = realpathSync(dir);
    if (dirname(real) !== realpathSync(projectStateDir(projectRoot, env, platform)) || real !== realpathSync(expected)) return null;
    const owner = JSON.parse(readFileSync(join(expected, "owner.json"), "utf8")) as { projectRoot?: unknown; chainId?: unknown };
    return owner.projectRoot === projectRoot && owner.chainId === chainId ? expected : null;
  } catch {
    return null;
  }
}

export function removeChainStateSafe(dir: string, projectRoot: string, chainId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const expected = validChainDir(dir, projectRoot, chainId, env);
  if (!expected) return false;
  return withChainLock(expected, () => {
    // Revalida com a trava pega: o caminho não pode ter sido trocado por um link no meio.
    if (validChainDir(dir, projectRoot, chainId, env) !== expected || anyAttemptAlive(expected) || anyClaimAlive(expected)) return false;
    rmSync(expected, { recursive: true, force: true });
    return true;
  }) ?? false;
}


/**
 * Trava curta por cadeia, compartilhada por quem usa o estado e pela limpeza. Usa o withFileLock do store (recuperação
 * de trava morta por geração) num arquivo IRMÃO do diretório (<cadeia>.lock), que sobrevive à remoção da cadeia.
 * null = trava não obtida no prazo ou erro de sistema de arquivos.
 */
export function withChainLock<T>(chainDir: string, fn: () => T, waitMs = 5000): T | null {
  if (!existsSync(chainDir)) return null;
  try { return withFileLock(`${chainDir}.lock`, waitMs, fn); }
  catch { return null; }
}

/** Marca o estado da cadeia como em uso (delegação ou descoberta). A limpeza nunca apaga com marca viva. */
export function claimChainState(chainDir: string): () => void {
  const marker = join(chainDir, `inuse-${process.pid}-${randomBytes(4).toString("hex")}.json`);
  const ok = withChainLock(chainDir, () => { replaceFile(marker, JSON.stringify({ pid: process.pid })); touchLastUsed(chainDir); return true; });
  if (!ok) throw new Error(`estado do gemini ocupado pela limpeza: ${chainDir}`);
  return () => rmSync(marker, { force: true });
}

function anyClaimAlive(chainDir: string): boolean {
  if (!existsSync(chainDir)) return false;
  return readdirSync(chainDir).some((n) => {
    if (!n.startsWith("inuse-")) return false;
    try { return isAlive((JSON.parse(readFileSync(join(chainDir, n), "utf8")) as { pid?: unknown }).pid); } catch { return false; }
  });
}

/**
 * Apaga estados terminais e órfãos; retomáveis só com olderThanDays; ativos nunca. A classe é conferida de novo
 * com a trava da cadeia pega, logo antes de apagar, e um executor vivo registrado conta como ativo.
 */
export function pruneGeminiStates(
  opts: { olderThanDays?: number; classify(projectRoot: string, chainId: string): ChainClass; onScanError?(what: string, reason: string): void },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const removed: string[] = [];
  const effective = (projectRoot: string, chainId: string, dir: string): ChainClass => {
    if (anyAttemptAlive(dir) || anyClaimAlive(dir)) return "active";
    // Raiz do projeto ausente: apagado ou num volume desmontado, indistinguíveis; só sai por idade (--older-than).
    const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
    try { statSync(projectRoot); } catch (e) { return gone(e) ? "resumable" : "active"; }
    // Projeto acessível: só a ausência confirmada do .duo faz órfã; sem acesso ao .duo, o HOME fica.
    // A entrada .duo é conferida sem seguir link (lstat): um .duo que é link para um volume desmontado ainda existe.
    try { lstatSync(join(projectRoot, ".duo")); }
    catch (e) { return gone(e) ? "orphan" : "active"; }
    try { statSync(join(projectRoot, ".duo")); } catch (e) { return gone(e) ? "resumable" : "active"; }
    // O mesmo para .duo/runs: link para volume desmontado esconde os registros, e sem eles a cadeia pareceria órfã.
    const runs = join(projectRoot, ".duo", "runs");
    try { lstatSync(runs); } catch (e) { if (!gone(e)) return "active"; return opts.classify(projectRoot, chainId); }
    try { statSync(runs); } catch (e) { return gone(e) ? "resumable" : "active"; }
    return opts.classify(projectRoot, chainId);
  };
  const eligible = (cls: ChainClass, mtimeMs: number) =>
    cls === "terminal" || cls === "orphan" || (cls === "resumable" && opts.olderThanDays !== undefined && Date.now() - mtimeMs >= opts.olderThanDays * 86400_000);
  // No Windows, também a raiz antiga (XDG/.local/state, usada antes do suporte ao Windows): só para limpar, nunca para
  // lançar o agy de novo com aquele perfil.
  const roots: NodeJS.Platform[] = platform === "win32" ? ["win32", "linux"] : [platform];
  const scanError = (what: string, e: unknown) => {
    const reason = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    if (opts.onScanError) opts.onScanError(what, reason); else throw e;
  };
  if (platform === "win32") {
    try { const root = checkedProbeRoot(env, platform, false); removed.push(...sweepProbeDirs(root)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") scanError("pastas de sonda", e); }
  }
  // Cada raiz por si: a nova indisponível (LOCALAPPDATA/USERPROFILE inválidos) não impede limpar a antiga.
  // Raiz antiga ausente não é erro (listGeminiStates devolve vazio); falha de leitura de qualquer raiz é reportada.
  const listed = (plat: NodeJS.Platform) => { try { return listGeminiStates(env, plat); } catch (e) { scanError(plat === "linux" && platform === "win32" ? "raiz antiga do estado" : "raiz do estado", e); return []; } };
  // Raiz nova redirecionada (link/junction em duo ou gemini-state): nada dela é listado nem apagado.
  let currentUnsafe = false;
  if (platform === "win32") {
    try { const { base, parts } = win32StateChain(env); safeDirChain(base, parts, false); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") { currentUnsafe = true; scanError("raiz do estado", e); } }
  }
  // Raiz antiga no Windows: conferida (sem link/junction em duo e gemini-state) e pulada se for a mesma pasta da nova.
  let legacyUnsafe = false;
  if (platform === "win32") {
    const legacyBase = env.XDG_STATE_HOME ?? join(realHome(env), ".local", "state");
    try {
      const legacyRoot = safeDirChain(legacyBase, ["duo", "gemini-state"], false);
      // Mesma árvore da nova (mesma pasta, ou uma dentro da outra, inclusive pelo destino de um link recusado): pula.
      let currentReal: string | null = null;
      try { currentReal = realpathSync(geminiStateRoot(env, "win32")); } catch { currentReal = null; }
      // Por identidade (dispositivo + inode/fileId), não por texto: no NTFS a mesma pasta pode ter grafias diferentes
      // (caixa, nome curto 8.3).
      if (currentReal !== null && (sameOrInside(legacyRoot, currentReal) || sameOrInside(currentReal, legacyRoot))) legacyUnsafe = true;
    } catch (e) {
      legacyUnsafe = true;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") scanError("raiz antiga do estado", e);
    }
  }
  const skip = (plat: NodeJS.Platform) => (plat === platform && currentUnsafe) || (plat === "linux" && platform === "win32" && legacyUnsafe);
  for (const plat of roots) for (const s of (skip(plat) ? [] : listed(plat))) {
    if (!eligible(effective(s.projectRoot, s.chainId, s.dir), s.mtimeMs)) continue;
    // Só apaga o caminho validado (nome, hash do projeto, dono, sem link), conferido de novo com a trava pega.
    if (!validChainDir(s.dir, s.projectRoot, s.chainId, env, plat)) continue;
    const gone = withChainLock(s.dir, () => {
      const expected = validChainDir(s.dir, s.projectRoot, s.chainId, env, plat);
      if (!expected || !eligible(effective(s.projectRoot, s.chainId, expected), lastUsedMs(expected))) return false;
      removeChainState(expected);
      return true;
    }, 0);
    if (gone) removed.push(s.dir);
  }
  return removed;
}
