// Desfazer um git apply que falhou no meio: só o que o apply fez volta; o resto fica e é relatado.
import { strict as assert } from "node:assert";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { foldersToCreate, pathStates, rollbackApply, type After, type Planned } from "../src/orchestration/control.js";

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "duo-rollback-"));
  spawnSync("git", ["init", "-q"], { cwd: d });
  return d;
}
const blob = (root: string, text: string) => spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: text, encoding: "utf8" }).stdout.trim();
function plan(root: string, rels: string[], after: After[]): Planned[] {
  const st = pathStates(root, rels, true);
  assert.ok(!("error" in st));
  return rels.map((rel, i) => ({ rel, abs: join(root, rel), before: st[i]!, after: after[i]!, mode: null }));
}

describe("rollback do apply", () => {
  it("a file the apply removed comes back; an edit made during the apply stays and is reported", () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "a0\n"); writeFileSync(join(root, "b.txt"), "b0\n");
    const p = plan(root, ["a.txt", "b.txt"], [{ kind: "blob", id: blob(root, "a1\n") }, { kind: "blob", id: blob(root, "b1\n") }]);
    rmSync(join(root, "a.txt"));
    writeFileSync(join(root, "b.txt"), "edição do usuário\n");
    const r = rollbackApply(root, p, []);
    assert.deepEqual(r, { conflicts: ["b.txt"], lost: [] });
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a0\n");
    assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "edição do usuário\n");
  });

  it("a file the apply already rewrote goes back, with its mode; a mode-only change is undone", { skip: process.platform === "win32" }, () => {
    const root = repo();
    writeFileSync(join(root, "a.txt"), "a0\n"); chmodSync(join(root, "a.txt"), 0o600);
    writeFileSync(join(root, "run.sh"), "echo\n"); chmodSync(join(root, "run.sh"), 0o644);
    const p = plan(root, ["a.txt", "run.sh"], [{ kind: "blob", id: blob(root, "a1\n") }, { kind: "same" }]);
    rmSync(join(root, "a.txt")); writeFileSync(join(root, "a.txt"), "a1\n");
    chmodSync(join(root, "run.sh"), 0o755);
    assert.deepEqual(rollbackApply(root, p, []), { conflicts: [], lost: [] });
    assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "a0\n");
    assert.equal(statSync(join(root, "a.txt")).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, "run.sh")).mode & 0o777, 0o644);
  });

  it("file replaced by a folder: the new child and the created folder go, the file comes back", () => {
    const root = repo();
    writeFileSync(join(root, "item"), "x\n");
    const rels = ["item", "item/child"];
    const created = foldersToCreate(root, rels);
    const p = plan(root, rels, [{ kind: "absent" }, { kind: "blob", id: blob(root, "c\n") }]);
    rmSync(join(root, "item")); mkdirSync(join(root, "item")); writeFileSync(join(root, "item", "child"), "c\n");
    assert.deepEqual(rollbackApply(root, p, created), { conflicts: [], lost: [] });
    assert.ok(lstatSync(join(root, "item")).isFile());
    assert.equal(readFileSync(join(root, "item"), "utf8"), "x\n");
  });

  it("folder replaced by a file: the new file goes and the folder's file comes back", () => {
    const root = repo();
    mkdirSync(join(root, "item")); writeFileSync(join(root, "item", "child"), "c\n");
    const rels = ["item/child", "item"];
    const created = foldersToCreate(root, rels);
    const p = plan(root, rels, [{ kind: "absent" }, { kind: "blob", id: blob(root, "x\n") }]);
    rmSync(join(root, "item"), { recursive: true }); writeFileSync(join(root, "item"), "x\n");
    assert.deepEqual(rollbackApply(root, p, created), { conflicts: [], lost: [] });
    assert.equal(readFileSync(join(root, "item", "child"), "utf8"), "c\n");
  });
});
