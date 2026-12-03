// Depois de um git apply que falhou no meio: só volta o que sumiu; nada é apagado nem sobrescrito.
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, readlinkSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { parentModes, pathStates, rollbackApply, type Planned } from "../src/orchestration/control.js";

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "duo-rollback-"));
  spawnSync("git", ["init", "-q"], { cwd: d });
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
    const root = repo(), fora = mkdtempSync(join(tmpdir(), "duo-fora-"));
    mkdirSync(join(root, "d")); writeFileSync(join(root, "d", "x.txt"), "x\n");
    const p = plan(root, ["d/x.txt"]);
    rmSync(join(root, "d"), { recursive: true }); symlinkSync(fora, join(root, "d"));
    const r = rollbackApply(root, p);
    assert.deepEqual(r.restored, []);
    assert.equal(existsSync(join(fora, "x.txt")), false);
  });

  it("a parent folder that is a link refuses the backup", posix, () => {
    const root = repo(), fora = mkdtempSync(join(tmpdir(), "duo-fora-"));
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

  it("a replace ref does not change the bytes restored", () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "original\n");
    const p = plan(root, ["a.txt"]);
    const other = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "substituto\n", encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["replace", (p[0]!.before as { id: string }).id, other], { cwd: root });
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
