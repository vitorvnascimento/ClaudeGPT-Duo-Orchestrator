// Depois de um git apply que falhou no meio: só volta o que sumiu; nada é apagado nem sobrescrito.
import { strict as assert } from "node:assert";
import { chmodSync, chownSync, existsSync, linkSync, readlinkSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { modeWidening, parentModes, pathStates, rollbackApply, type Planned } from "../src/orchestration/control.js";
import { LOCAL_GIT_ENV, objectAccess, objectExposes, reachableRead, regroups } from "../src/git.js";

// Sem GIT_DIR, GIT_CONFIG etc. de quem roda a suíte: o git das preparações escreveria fora dos repositórios temporários.
// Só as variáveis que desviam o repositório saem; GIT_CONFIG_GLOBAL/NOSYSTEM de quem isola a suíte ficam.
for (const k of Object.keys(process.env)) if (LOCAL_GIT_ENV.has(process.platform === "win32" ? k.toUpperCase() : k)) delete process.env[k];

const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

function repo(): string {
  const d = tmp("duo-rollback-");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: d }).status, 0);
  return d;
}
function plan(root: string, rels: string[]): Planned[] {
  const st = pathStates(root, rels, true);
  assert.ok(!("error" in st), JSON.stringify(st));
  return rels.map((rel, i) => ({ rel, abs: join(root, rel), before: st[i]! }));
}
const posix = { skip: process.platform === "win32" };

describe("rollback do apply", () => {
  it("a file the apply removed comes back; an edit made meanwhile and a rewritten file stay and are reported", () => {
    const root = repo();
    for (const [f, t] of [["a.txt", "a0\n"], ["b.txt", "b0\n"], ["c.txt", "c0\n"]]) writeFileSync(join(root, f!), t!);
    const p = plan(root, ["a.txt", "b.txt", "c.txt"]);
    rmSync(join(root, "a.txt"));
    writeFileSync(join(root, "b.txt"), "edição do usuário\n");
    writeFileSync(join(root, "c.txt"), "c1\n");
    assert.deepEqual(rollbackApply(root, p), { restored: ["a.txt"], changed: ["b.txt", "c.txt"], lost: [] });
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a0\n");
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "edição do usuário\n");
  });

  for (const fail of [false, true]) it(`rollback prepara o blob em privado mesmo se o chmod falhar (falha=${fail})`, (t) => {
    const root = repo(), rel = "arquivo.txt", abs = join(root, rel);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(abs, "anterior");
    const p = plan(root, [rel]);
    rmSync(abs);
    let publishedEarly: boolean | undefined;
    const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
    const chmod = fs.fchmodSync;
    const hook = t.mock.method(fs, "fchmodSync", (fd: number, mode: number) => {
      publishedEarly = existsSync(abs);
      if (!publishedEarly) writeFileSync(abs, "edição", { flag: "wx" });
      if (fail) throw new Error("falha de chmod simulada");
      chmod(fd, mode);
    });
    syncBuiltinESMExports();
    try {
      const result = rollbackApply(root, p);
      assert.equal(publishedEarly, false, "destino visível antes de concluir o chmod");
      assert.deepEqual(result, { restored: [], changed: fail ? [] : [rel], lost: fail ? [rel] : [] });
      assert.equal(readFileSync(abs, "utf8"), "edição");
      assert.deepEqual(fs.readdirSync(root).sort(), [".git", rel]);
    } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  });

  for (const editor of [false, true]) it(`sem hard link no Windows, a cópia exclusiva nunca substitui o destino (editor=${editor})`, (t) => {
    const root = repo(), rel = "arquivo.txt", abs = join(root, rel);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(abs, "anterior");
    const p = plan(root, [rel]);
    rmSync(abs);
    const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    // O editor grava logo depois de qualquer conferência de ausência, antes da publicação.
    let armed = false;
    const edit = () => { if (armed && editor) { armed = false; writeFileSync(abs, "edição", { flag: "wx" }); } };
    const lstat = fs.lstatSync, copy = fs.copyFileSync;
    const hooks = [
      t.mock.method(fs, "linkSync", () => { armed = true; throw Object.assign(new Error("sem hard link"), { code: "EPERM" }); }),
      t.mock.method(fs, "lstatSync", ((path: string, opts?: object) => { const r = lstat(path, opts as never); if (path === abs) edit(); return r; }) as typeof fs.lstatSync),
      t.mock.method(fs, "copyFileSync", (src: string, dest: string, mode?: number) => { edit(); copy(src, dest, mode); }),
    ];
    syncBuiltinESMExports();
    try {
      const result = rollbackApply(root, p);
      assert.deepEqual(result, { restored: editor ? [] : [rel], changed: editor ? [rel] : [], lost: [] });
      assert.equal(readFileSync(abs, "utf8"), editor ? "edição" : "anterior");
      assert.deepEqual(fs.readdirSync(root).sort(), [".git", rel]);
    } finally { for (const h of hooks) h.mock.restore(); Object.defineProperty(process, "platform", platform); syncBuiltinESMExports(); }
  });

  it("falha ao limpar o temporário não muda o que voltou", (t) => {
    const root = repo(), rel = "arquivo.txt", abs = join(root, rel);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(abs, "anterior");
    const p = plan(root, [rel]);
    rmSync(abs);
    const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
    const hook = t.mock.method(fs, "rmSync", () => { throw Object.assign(new Error("preso pelo indexador"), { code: "EBUSY" }); });
    syncBuiltinESMExports();
    let result;
    try { result = rollbackApply(root, p); } finally { hook.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual({ ...result, leftovers: undefined }, { restored: [rel], changed: [], lost: [], leftovers: undefined });
    const left = result!.leftovers ?? [];
    assert.equal(left.length, 1);
    assert.match(left[0]!, /^\.duo-rollback-[0-9a-f-]+$/);
    assert.equal(readFileSync(abs, "utf8"), "anterior");
  });

  it("a new file and a mode change are reported, never removed or undone", posix, () => {
    const root = repo();
    writeFileSync(join(root, "run.sh"), "echo\n"); chmodSync(join(root, "run.sh"), 0o644);
    const p = plan(root, ["run.sh", "novo.txt"]);
    chmodSync(join(root, "run.sh"), 0o755); writeFileSync(join(root, "novo.txt"), "n\n");
    assert.deepEqual(rollbackApply(root, p), { restored: [], changed: ["run.sh", "novo.txt"], lost: [] });
    assert.ok(existsSync(join(root, "novo.txt")));
  });

  it("a restored file gets back its full mode, and a permission change alone is reported", posix, () => {
    const root = repo();
    writeFileSync(join(root, "g.txt"), "g\n"); chmodSync(join(root, "g.txt"), 0o664);
    writeFileSync(join(root, "priv.txt"), "p\n"); chmodSync(join(root, "priv.txt"), 0o600);
    const p = plan(root, ["g.txt", "priv.txt"]);
    rmSync(join(root, "g.txt")); chmodSync(join(root, "priv.txt"), 0o644);
    assert.deepEqual(rollbackApply(root, p), { restored: ["g.txt"], changed: ["priv.txt"], lost: [] });
    assert.equal(statSync(join(root, "g.txt")).mode & 0o777, 0o664);
  });

  it("a folder is judged after its files come back", () => {
    const root = repo();
    mkdirSync(join(root, "item")); writeFileSync(join(root, "item", "child"), "c\n");
    const p = plan(root, ["item", "item/child"]);
    rmSync(join(root, "item"), { recursive: true });
    assert.deepEqual(rollbackApply(root, p), { restored: ["item/child"], changed: [], lost: [] });
  });

  it("an unreadable parent folder stops the backup instead of counting as absent", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const root = repo();
    mkdirSync(join(root, "d")); mkdirSync(join(root, "d", "e")); writeFileSync(join(root, "d", "e", "x.txt"), "x\n");
    chmodSync(join(root, "d"), 0o000);
    try { assert.ok("error" in (pathStates(root, ["d/e/x.txt"], true) as object)); }
    finally { chmodSync(join(root, "d"), 0o755); }
  });

  it("a parent folder turned into a link is never written through", posix, () => {
    const root = repo(), fora = tmp("duo-fora-");
    mkdirSync(join(root, "d")); writeFileSync(join(root, "d", "x.txt"), "x\n");
    const p = plan(root, ["d/x.txt"]);
    rmSync(join(root, "d"), { recursive: true }); symlinkSync(fora, join(root, "d"));
    const r = rollbackApply(root, p);
    assert.deepEqual(r.restored, []);
    assert.equal(existsSync(join(fora, "x.txt")), false);
  });

  it("a parent folder that is a link refuses the backup", posix, () => {
    const root = repo(), fora = tmp("duo-fora-");
    writeFileSync(join(fora, "segredo.txt"), "s\n"); symlinkSync(fora, join(root, "d"));
    assert.match(JSON.stringify(pathStates(root, ["d/segredo.txt"], true)), /pasta acima é link/);
  });

  it("a link whose target is not UTF-8 comes back with the same bytes", { skip: process.platform !== "linux" && process.platform !== "darwin" }, () => {
    const root = repo();
    const target = Buffer.from([0x61, 0xff, 0x62]);
    try { symlinkSync(target, join(root, "l")); } catch { return; } // sistema de arquivos que não aceita esses bytes
    const p = plan(root, ["l"]);
    rmSync(join(root, "l"));
    assert.deepEqual(rollbackApply(root, p).restored, ["l"]);
    assert.ok(readlinkSync(join(root, "l"), { encoding: "buffer" }).equals(target));
  });

  it("a private folder the apply emptied comes back with its own mode", posix, () => {
    const root = repo();
    mkdirSync(join(root, "priv")); writeFileSync(join(root, "priv", "x"), "x\n"); chmodSync(join(root, "priv"), 0o700);
    const p = plan(root, ["priv/x"]).map((e) => ({ ...e, dirModes: parentModes(root, ["priv/x"]) }));
    rmSync(join(root, "priv"), { recursive: true });
    assert.deepEqual(rollbackApply(root, p).restored, ["priv/x"]);
    assert.equal(statSync(join(root, "priv")).mode & 0o777, 0o700);
  });

  it("a private folder the apply recreated with a wider mode does not get the file back", posix, () => {
    const root = repo();
    mkdirSync(join(root, "priv")); writeFileSync(join(root, "priv", "x"), "x\n"); chmodSync(join(root, "priv"), 0o700);
    const p = plan(root, ["priv/x"]).map((e) => ({ ...e, dirModes: parentModes(root, ["priv/x"]) }));
    rmSync(join(root, "priv"), { recursive: true }); mkdirSync(join(root, "priv")); chmodSync(join(root, "priv"), 0o755);
    assert.deepEqual(rollbackApply(root, p), { restored: [], changed: [], lost: ["priv/x"] });
    assert.equal(existsSync(join(root, "priv", "x")), false);
  });

  // Grupo da pasta diferente do da pasta acima (a que uma pasta nova herda): precisa de dois grupos do usuário.
  const otherGroup = (dir: string) => (process.getgroups?.() ?? []).find((g) => g !== statSync(dir).gid);
  const groupSkip = { skip: process.platform === "win32" || otherGroup(tmpdir()) === undefined };

  it("a shared folder the apply emptied comes back with its own group before its mode", groupSkip, () => {
    const root = repo(), g = otherGroup(root)!;
    mkdirSync(join(root, "shared")); writeFileSync(join(root, "shared", "x"), "x\n");
    chownSync(join(root, "shared"), process.getuid!(), g); chmodSync(join(root, "shared"), 0o770);
    const p = plan(root, ["shared/x"]).map((e) => ({ ...e, dirModes: parentModes(root, ["shared/x"]) }));
    rmSync(join(root, "shared"), { recursive: true });
    assert.deepEqual(rollbackApply(root, p).restored, ["shared/x"]);
    assert.equal(statSync(join(root, "shared")).gid, g);
    assert.equal(statSync(join(root, "shared")).mode & 0o777, 0o770);
  });

  it("a folder the apply recreated with another group does not get the file back", groupSkip, () => {
    const root = repo(), g = otherGroup(root)!;
    mkdirSync(join(root, "shared")); writeFileSync(join(root, "shared", "x"), "x\n");
    chownSync(join(root, "shared"), process.getuid!(), g); chmodSync(join(root, "shared"), 0o770);
    const p = plan(root, ["shared/x"]).map((e) => ({ ...e, dirModes: parentModes(root, ["shared/x"]) }));
    rmSync(join(root, "shared"), { recursive: true }); mkdirSync(join(root, "shared")); chmodSync(join(root, "shared"), 0o770);
    assert.deepEqual(rollbackApply(root, p), { restored: [], changed: [], lost: ["shared/x"] });
  });

  it("a restored file gets back its own group before its mode", groupSkip, () => {
    const root = repo(), g = otherGroup(root)!;
    writeFileSync(join(root, "s.txt"), "s\n"); chownSync(join(root, "s.txt"), process.getuid!(), g); chmodSync(join(root, "s.txt"), 0o640);
    const p = plan(root, ["s.txt"]);
    rmSync(join(root, "s.txt"));
    assert.deepEqual(rollbackApply(root, p).restored, ["s.txt"]);
    assert.equal(statSync(join(root, "s.txt")).gid, g);
    assert.equal(statSync(join(root, "s.txt")).mode & 0o777, 0o640);
  });

  it("a file whose group cannot be given back is not restored and leaves nothing behind", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const root = repo();
    writeFileSync(join(root, "s.txt"), "s\n");
    const [e] = plan(root, ["s.txt"]);
    const foreign = [0, 1, 2, 3, 4, 5].find((gid) => !(process.getgroups?.() ?? []).includes(gid))!;
    rmSync(join(root, "s.txt"));
    assert.deepEqual(rollbackApply(root, [{ ...e!, before: { ...(e!.before as object), gid: foreign } as Planned["before"] }]), { restored: [], changed: [], lost: ["s.txt"] });
    assert.equal(existsSync(join(root, "s.txt")), false);
  });

  it("a file git would recreate more open than it is now is listed, executables included", () => {
    const files = [{ rel: "priv.txt", mode: 0o600 }, { rel: "grp.txt", mode: 0o640 }, { rel: "open.txt", mode: 0o644 },
      { rel: "run.sh", mode: 0o744 }, { rel: "tool.sh", mode: 0o755 }, { rel: "gx.txt", mode: 0o654 }];
    // execução pelo bit do dono, como o git: 0654 é 100644 e volta 0644 (nada alarga)
    assert.deepEqual(modeWidening(files, 0o022), ["priv.txt", "grp.txt", "run.sh"]);
    assert.deepEqual(modeWidening(files, 0o027), ["priv.txt", "run.sh"]);
    assert.deepEqual(modeWidening(files, 0o077), []);
  });

  it("a recreated file that hands group read to another group is flagged, per platform rule", () => {
    const f = { mode: 0o640, gid: 20 };
    assert.equal(regroups(f, { mode: 0o755, gid: 80 }, 0o027, "darwin", 20), true); // BSD: grupo da pasta
    assert.equal(regroups(f, { mode: 0o755, gid: 20 }, 0o027, "darwin", 80), false);
    assert.equal(regroups(f, { mode: 0o755, gid: 20 }, 0o027, "linux", 80), true); // Linux: egid
    assert.equal(regroups(f, { mode: 0o2755, gid: 20 }, 0o027, "linux", 80), false); // setgid: grupo da pasta
    assert.equal(regroups(f, { mode: 0o755, gid: 80 }, 0o022, "darwin", 20), true); // 0644: o grupo novo, antes "outros" sem leitura, passa a ler
    assert.equal(regroups(f, { mode: 0o755, gid: 80 }, 0o077, "darwin", 20), false);
    // o grupo antigo vira "outros": 0604 com umask 062 volta 0604, e quem só era do grupo antigo passa a ler
    assert.equal(regroups({ mode: 0o604, gid: 20 }, { mode: 0o755, gid: 80 }, 0o062, "darwin", 20), true);
    assert.equal(regroups({ mode: 0o604, gid: 20 }, { mode: 0o755, gid: 20 }, 0o062, "darwin", 20), false);
  });

  it("a file whose bytes the object database would show beyond it is flagged (umask, sharedRepository, group both ways)", () => {
    const plain = { read: 0o044, gids: [20] }; // umask 022
    assert.equal(objectExposes({ read: 0o044, gid: 20 }, plain), false);
    assert.equal(objectExposes({ read: 0, gid: 20 }, plain), true); // 0600, ou 0644 numa pasta 0700
    const group = { read: 0o040, gids: [80] }; // umask 027 ou sharedRepository=group sem outros
    assert.equal(objectExposes({ read: 0o040, gid: 80 }, group), false);
    assert.equal(objectExposes({ read: 0o040, gid: 20 }, group), true); // o grupo da pasta de objetos leria
    assert.equal(objectExposes({ read: 0o044, gid: 20 }, group), false); // outros já leem a origem
    assert.equal(objectExposes({ read: 0, gid: 20 }, { read: 0, gids: [80] }), false); // umask 077
    // 0604 na origem, objeto 0404 de outro grupo: o grupo antigo vira "outros" e passa a ler
    assert.equal(objectExposes({ read: 0o004, gid: 20 }, { read: 0o004, gids: [80] }), true);
    assert.equal(objectExposes({ read: 0o004, gid: 20 }, { read: 0o004, gids: [20] }), false);
  });

  it("objectAccess reads a valueless sharedRepository as group and lists checkout folders that do not cover the objects", posix, () => {
    const root = repo();
    writeFileSync(join(root, ".git", "config"), readFileSync(join(root, ".git", "config"), "utf8") + "[core]\n\tsharedRepository\n");
    const a = objectAccess(root, 0o077);
    assert.ok(!("error" in a), JSON.stringify(a));
    assert.equal(a.read, 0o040);
    assert.deepEqual(a.outside, []);
    for (const [value, read] of [["0002", 0o044], ["2", 0o044], ["01", 0o040], ["0", 0], ["0640", 0o040]] as const) {
      spawnSync("git", ["config", "core.sharedRepository", value], { cwd: root });
      const r = objectAccess(root, 0o077);
      assert.ok(!("error" in r) && r.read === read, `${value}: ${JSON.stringify(r)}`);
    }
    const c = spawnSync("git", ["-c", "user.name=duo", "-c", "user.email=duo@localhost", "-c", "commit.gpgSign=false", "commit", "-q", "--allow-empty", "-m", "b"], { cwd: root });
    assert.equal(c.status, 0, String(c.stderr));
    const linked = join(tmp("duo-linked-"), "wt");
    assert.equal(spawnSync("git", ["worktree", "add", "-q", linked], { cwd: root }).status, 0);
    const b = objectAccess(linked, 0o077);
    assert.ok(!("error" in b), JSON.stringify(b));
    assert.ok(b.outside.includes(realpathSync(linked)), JSON.stringify(b.outside));
  });

  it("the read a file really gives counts the folders above it inside the project", posix, () => {
    const root = repo();
    mkdirSync(join(root, "fechada")); writeFileSync(join(root, "fechada/a.txt"), "a\n");
    chmodSync(join(root, "fechada"), 0o700);
    const gid = statSync(join(root, "fechada/a.txt")).gid;
    assert.equal(reachableRead(root, "fechada/a.txt", { mode: 0o644, gid }), 0);
    chmodSync(join(root, "fechada"), 0o750);
    assert.equal(reachableRead(root, "fechada/a.txt", { mode: 0o644, gid }), 0o040);
    assert.equal(reachableRead(root, "fechada/a.txt", { mode: 0o644, gid: gid + 1 }), 0); // pasta de outro grupo
    chmodSync(join(root, "fechada"), 0o701); // o grupo da pasta usa o x de grupo (sem cair no de outros); outros passam
    assert.equal(reachableRead(root, "fechada/a.txt", { mode: 0o644, gid }), 0o004);
    chmodSync(join(root, "fechada"), 0o755);
    assert.equal(reachableRead(root, "fechada/a.txt", { mode: 0o644, gid }), 0o044);
  });

  it("a mode change between the first check and the backup refuses before any blob is written", posix, () => {
    const root = repo();
    writeFileSync(join(root, "s.txt"), "conteudo-privado-sentinela\n"); chmodSync(join(root, "s.txt"), 0o600);
    const r = pathStates(root, ["s.txt"], true, (mode) => (mode & 0o077) === 0);
    assert.deepEqual(r, { error: "recusado", refused: ["s.txt"] });
    const id = spawnSync("git", ["hash-object", "--stdin"], { cwd: root, input: "conteudo-privado-sentinela\n", encoding: "utf8" }).stdout.trim();
    assert.notEqual(spawnSync("git", ["cat-file", "-e", id], { cwd: root }).status, 0);
  });

  it("a file with another hard link refuses the backup", posix, () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "a\n"); linkSync(join(root, "a.txt"), join(root, "b.txt"));
    assert.match(JSON.stringify(pathStates(root, ["a.txt"], true)), /hard link/);
  });

  it("a replace ref does not change the bytes restored", () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "original\n");
    const p = plan(root, ["a.txt"]);
    const other = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "substituto\n", encoding: "utf8" }).stdout.trim();
    const orig = (p[0]!.before as { id: string }).id;
    assert.equal(spawnSync("git", ["replace", orig, other], { cwd: root }).status, 0);
    // a troca vale para o cat-file comum: só o --no-replace-objects devolve o original
    assert.equal(spawnSync("git", ["cat-file", "blob", orig], { cwd: root, encoding: "utf8" }).stdout, "substituto\n");
    rmSync(join(root, "a.txt"));
    assert.deepEqual(rollbackApply(root, p).restored, ["a.txt"]);
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "original\n");
  });

  it("names with a newline or a leading quote are hashed as themselves", posix, () => {
    const root = repo();
    writeFileSync(join(root, "a\nb"), "1\n"); writeFileSync(join(root, '"q'), "2\n");
    const st = pathStates(root, ["a\nb", '"q'], false);
    assert.ok(!("error" in st));
    const id = (t: string) => spawnSync("git", ["hash-object", "--stdin"], { cwd: root, input: t, encoding: "utf8" }).stdout.trim();
    assert.deepEqual(st.map((x) => (x as { id: string }).id), [id("1\n"), id("2\n")]);
  });
});
