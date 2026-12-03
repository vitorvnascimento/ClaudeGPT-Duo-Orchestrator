// Depois de um git apply que falhou no meio: só volta o que sumiu; nada é apagado nem sobrescrito.
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { pathStates, rollbackApply, type Planned } from "../src/orchestration/control.js";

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

  it("names with a newline or a leading quote are hashed as themselves", posix, () => {
    const root = repo();
    writeFileSync(join(root, "a\nb"), "1\n"); writeFileSync(join(root, '"q'), "2\n");
    const st = pathStates(root, ["a\nb", '"q'], false);
    assert.ok(!("error" in st));
    const id = (t: string) => spawnSync("git", ["hash-object", "--stdin"], { cwd: root, input: t, encoding: "utf8" }).stdout.trim();
    assert.deepEqual(st.map((x) => (x as { id: string }).id), [id("1\n"), id("2\n")]);
  });
});
