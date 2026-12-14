// Conferência pós-tarefa do Gemini no Windows: retrato do checkout e das configs reais (só detecta, não contém).
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Dir, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { afterEach, describe, it } from "node:test";
import { git, hashPathStrict } from "../src/git.js";
import { CHAIN_SCAN_LIMIT, chainConfigFiles, geminiConfigRoots } from "../src/orchestration/drift-check.js";
import { batchByLength, compareDrift, takeDriftSnapshot } from "../src/orchestration/drift.js";

let dirs: string[] = [];
afterEach(() => { for (const d of dirs.reverse()) { try { chmodSync(d, 0o755); } catch { /* já removido */ } rmSync(d, { recursive: true, force: true }); } dirs = []; });
function tmp(prefix: string): string { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(d); return d; }
function g(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function repo(): string {
  const d = tmp("duo-drift-");
  g(d, "init", "-q");
  writeFileSync(join(d, "a.txt"), "a\n");
  writeFileSync(join(d, "b.txt"), "b\n");
  g(d, "add", ".");
  g(d, "commit", "-q", "-m", "base");
  return d;
}
const asRoot = process.getuid?.() === 0; // root lê arquivo com modo 000
const snap = (checkouts: string[], configRoots: string[] = []) => takeDriftSnapshot({ checkouts, configRoots });

describe("hashPathStrict", () => {
  it("separates missing from unreadable", { skip: process.platform === "win32" || asRoot }, () => {
    const d = tmp("duo-hps-");
    writeFileSync(join(d, "f"), "x");
    assert.ok("hash" in hashPathStrict(join(d, "f")));
    assert.deepEqual(hashPathStrict(join(d, "nope")), { missing: true });
    assert.deepEqual(hashPathStrict(join(d, "f", "under-file")), { missing: true });
    chmodSync(join(d, "f"), 0o000);
    assert.ok("error" in hashPathStrict(join(d, "f")));
  });
});

describe("drift snapshot", () => {
  it("a second write to an already-modified file is a change", () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty 1\n");
    const before = snap([r]);
    writeFileSync(join(r, "a.txt"), "dirty 2\n");
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual(out.changed, [join(r, "a.txt")]);
    assert.equal(out.incomplete, false);
  });

  it("nothing changed: empty and complete", () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    const out = compareDrift(snap([r]), snap([r]), []);
    assert.deepEqual(out, { changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false });
  });

  it("repositório aninhado não rastreado: edição interna não passa como conferida", () => {
    const r = repo(), nested = join(r, "sub");
    mkdirSync(nested);
    g(nested, "init", "-q");
    writeFileSync(join(nested, "x.txt"), "1\n");
    const before = snap([r]);
    writeFileSync(join(nested, "x.txt"), "2\n");
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual(out.unverified, [join(r, "sub/")]);
    assert.equal(out.incomplete, true);
  });

  it("arquivo rastreado trocado por pasta comum não vira repositório aninhado", () => {
    const r = repo();
    rmSync(join(r, "a.txt"));
    mkdirSync(join(r, "a.txt"));
    writeFileSync(join(r, "a.txt", "app.json"), "{}\n");
    const out = compareDrift(snap([r]), snap([r]), []);
    assert.deepEqual([out.unverified, out.incomplete], [[], false]);
  });

  it("arquivo rastreado trocado por um checkout aninhado fica não verificado", () => {
    const r = repo(), nested = join(r, "a.txt");
    rmSync(nested);
    mkdirSync(nested);
    g(nested, "init", "-q");
    writeFileSync(join(nested, "x.txt"), "1\n");
    const before = snap([r]);
    writeFileSync(join(nested, "x.txt"), "2\n");
    const out = compareDrift(before, snap([r]), []);
    assert.equal(out.incomplete, true);
    assert.ok(out.unverified.some((p) => p.startsWith(nested)), JSON.stringify(out));
  });

  it("troca de OID do gitlink aparece na conferência do índice", () => {
    const root = repo(), path = join(root, "vendor");
    const one = g(root, "rev-parse", "HEAD").trim();
    g(root, "commit", "--allow-empty", "-qm", "segundo");
    const two = g(root, "rev-parse", "HEAD").trim();
    g(root, "update-index", "--add", "--cacheinfo", `160000,${one},vendor`);
    g(root, "commit", "-qm", "gitlink");
    const before = snap([root]);
    g(root, "update-index", "--cacheinfo", `160000,${two},vendor`);
    const after = snap([root]);
    const result = compareDrift(before, after, []);
    delete before.checkouts[root]!.gitlinks; // marcador antigo
    assert.deepEqual(compareDrift(before, after, []).changed, []);
    assert.deepEqual(result.changed, [path]);
    assert.deepEqual(result.unverified, [path]);
    assert.equal(result.incomplete, true);
  });

  it("F1: submódulo fica fora dos dois retratos e torna a conferência incompleta", () => {
    const root = repo(), source = repo(), child = join(root, "vendor");
    writeFileSync(join(source, ".gitattributes"), "a.txt filter=probe\n");
    g(source, "add", ".gitattributes");
    g(source, "commit", "-qm", "attributes");
    g(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "vendor");
    g(root, "commit", "-qm", "submodule");
    g(root, "config", "submodule.vendor.ignore", "none");

    // O filtro escreve apenas um blob no banco de objetos do repositório temporário.
    writeFileSync(join(child, "a.txt"), "x\n");
    utimesSync(join(child, "a.txt"), 1, 1);
    g(child, "config", "filter.probe.clean", "git hash-object -w --stdin");
    const oid = g(child, "hash-object", "--no-filters", "a.txt").trim();
    const sentinel = g(child, "rev-parse", "--git-path", `objects/${oid.slice(0, 2)}/${oid.slice(2)}`).trim();
    const objectPath = resolve(child, sentinel);
    assert.equal(existsSync(objectPath), false);
    const before = snap([root]);
    assert.equal(existsSync(objectPath), false);
    assert.ok(before.errors.some(e => e.includes("submódulo") && e.includes("vendor")), JSON.stringify(before.errors));
    writeFileSync(join(root, "b.txt"), "mudança no pai\n");
    const after = snap([root]);
    assert.equal(existsSync(objectPath), false);
    assert.ok(after.errors.some(e => e.includes("submódulo") && e.includes("vendor")));
    const result = compareDrift(before, after, []);
    assert.equal(result.incomplete, true);
    assert.deepEqual(result.unverified, [child]);
    assert.deepEqual(result.changed, [join(root, "b.txt")]);

    // O status e o diff usados pelo snapshot/patch ainda mostram a troca de ponteiro no pai.
    const previous = g(source, "rev-parse", "HEAD^").trim();
    g(root, "update-index", "--cacheinfo", `160000,${previous},vendor`);
    for (const args of [["status", "--porcelain"], ["diff", "--cached", "--name-only", "HEAD"]]) {
      const run = git(root, args);
      assert.ok(run.ok, run.stderr);
      assert.match(run.stdout, /vendor/);
    }
    assert.equal(existsSync(objectPath), false);
    g(child, "hash-object", "--path=a.txt", "a.txt");
    assert.equal(existsSync(objectPath), true, "controle positivo do filtro no próprio submódulo");
  });

  it("a sibling worktree moving between clean commits is a change through its HEAD", () => {
    const r = repo();
    const wt = join(tmp("duo-drift-wt-"), "sib");
    g(r, "worktree", "add", "-q", "--detach", wt);
    const before = snap([r, wt]);
    writeFileSync(join(wt, "b.txt"), "b2\n");
    g(wt, "commit", "-q", "-am", "next");
    const out = compareDrift(before, snap([r, wt]), []);
    assert.deepEqual(out.changed, [`${realpathSync(wt)} (HEAD)`]);
  });

  it("a staged-only change that keeps MM is a change through the index", () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "staged 1\n");
    g(r, "add", "a.txt");
    writeFileSync(join(r, "a.txt"), "worktree\n");
    const before = snap([r]);
    writeFileSync(join(r, "a.txt"), "staged 2\n");
    g(r, "add", "a.txt");
    writeFileSync(join(r, "a.txt"), "worktree\n");
    assert.match(g(r, "status", "--porcelain"), /^MM a\.txt/m);
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, "a.txt")]);
  });

  it("an untracked file created during the attempt is a change", () => {
    const r = repo();
    const before = snap([r]);
    mkdirSync(join(r, "novo"));
    writeFileSync(join(r, "novo", "x.txt"), "x");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, "novo", "x.txt")]);
  });

  it("a .gemini root that appears between snapshots is a change; one that stays absent is not", () => {
    const r = repo();
    const home = tmp("duo-drift-home-");
    const root = join(home, ".gemini");
    const before = snap([r], [root]);
    assert.equal(before.roots[root], "absent");
    assert.deepEqual(compareDrift(before, snap([r], [root]), []), { changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false });
    mkdirSync(root);
    writeFileSync(join(root, "settings.json"), "{}");
    const out = compareDrift(before, snap([r], [root]), []);
    assert.deepEqual(out.changed, [root]);
    assert.equal(out.incomplete, false);
  });

  it("agy history in the profile .gemini: logs and presence left out, read-back history checked by metadata past the 2000 ceiling", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), ".gemini");
    const cli = join(root, "antigravity-cli");
    for (const d of ["brain/c1/.system_generated/logs", "conversations", "presence", "implicit", "log"]) mkdirSync(join(cli, d), { recursive: true });
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "config.json"), "{}");
    // past the 2000-entry ceiling inside the history: it must not make the check incomplete
    for (let i = 0; i < 2100; i++) writeFileSync(join(cli, "brain", "c1", `${i}.md`), "x");
    const shot = () => takeDriftSnapshot({ checkouts: [r], configRoots: [root], profileGemini: root });
    const before = shot();
    writeFileSync(join(cli, "presence", "c2.lock"), "");
    writeFileSync(join(cli, "log", "cli-1.log"), "log");
    assert.deepEqual(compareDrift(before, shot(), []), { changed: [], appliedNotes: [], hiddenUnchecked: [], unverified: [], incomplete: false });
    // what agy reads back into a conversation is still seen: a new file, and an existing one rewritten
    writeFileSync(join(cli, "implicit", "c2.pb"), "planted");
    writeFileSync(join(cli, "brain", "c1", "7.md"), "planted instructions");
    const out = compareDrift(before, shot(), []);
    assert.deepEqual(out.changed, [join(cli, "brain", "c1", "7.md"), join(cli, "implicit", "c2.pb")]);
    assert.equal(out.incomplete, false);
    writeFileSync(join(root, "config", "config.json"), '{"hooks":{}}');
    assert.ok(compareDrift(before, shot(), []).changed.includes(join(root, "config", "config.json")));
    // an excluded folder turning into something else is still seen
    rmSync(join(cli, "log"), { recursive: true });
    writeFileSync(join(cli, "log"), "x");
    assert.ok(compareDrift(before, shot(), []).changed.includes(join(cli, "log")));
  });

  it("another .gemini root (e.g. under AppData) keeps the full check, history folders included", () => {
    const r = repo();
    const profile = join(tmp("duo-drift-home-"), ".gemini");
    const vendor = join(tmp("duo-drift-appdata-"), "Vendor", ".gemini");
    mkdirSync(join(vendor, "antigravity-cli", "log"), { recursive: true });
    const shot = () => takeDriftSnapshot({ checkouts: [r], configRoots: [profile, vendor], profileGemini: profile });
    const before = shot();
    writeFileSync(join(vendor, "antigravity-cli", "log", "cli-1.log"), "x");
    assert.deepEqual(compareDrift(before, shot(), []).changed, [join(vendor, "antigravity-cli", "log", "cli-1.log")]);
  });

  it("a file inside an existing config root changing size is a change", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), ".gemini");
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "config.json"), "{}");
    const before = snap([r], [root]);
    writeFileSync(join(root, "config", "config.json"), '{"plugins":{}}');
    assert.deepEqual(compareDrift(before, snap([r], [root]), []).changed, [join(root, "config", "config.json")]);
  });

  it("an unreadable dirty file makes the check incomplete, never clean", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    const before = snap([r]);
    chmodSync(join(r, "a.txt"), 0o000);
    const after = snap([r]);
    assert.ok(after.errors.length > 0);
    const out = compareDrift(before, after, []);
    assert.equal(out.incomplete, true);
    // O observador não leu o conteúdo: o caminho fica não verificado, não "mudado".
    assert.deepEqual(out.changed, []);
    assert.deepEqual(out.unverified, [join(r, "a.txt")]);
    // Mudança observada em outro caminho continua em changed.
    writeFileSync(join(r, "b.txt"), "x\n");
    g(r, "add", "b.txt");
    assert.ok(compareDrift(before, snap([r]), []).changed.includes(join(r, "b.txt")));
  });

  it("a clean file that turns dirty and unreadable is unverified, not changed", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    const before = snap([r]);
    writeFileSync(join(r, "a.txt"), "dirty\n");
    chmodSync(join(r, "a.txt"), 0o000);
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual(out.changed, []);
    assert.deepEqual(out.unverified, [join(r, "a.txt")]);
  });

  it("index of a file dirty in both snapshots: losing read access alone is unverified, a staged change is changed", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    const before = snap([r]);
    chmodSync(join(r, "a.txt"), 0o000);
    const lost = compareDrift(before, snap([r]), []);
    assert.deepEqual([lost.changed, lost.unverified], [[], [join(r, "a.txt")]]);
    chmodSync(join(r, "a.txt"), 0o644);
    g(r, "add", "a.txt");
    chmodSync(join(r, "a.txt"), 0o000);
    const staged = compareDrift(before, snap([r]), []);
    assert.deepEqual([staged.changed, staged.unverified], [[join(r, "a.txt")], [join(r, "a.txt")]]);
  });

  it("an unreadable dirty file that is then deleted is changed (the deletion is observed) and stays unverified", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    chmodSync(join(r, "a.txt"), 0o000);
    const before = snap([r]);
    rmSync(join(r, "a.txt"));
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual([out.changed, out.unverified], [[join(r, "a.txt")], [join(r, "a.txt")]]);
  });

  it("an unreadable untracked file that disappears from or appears in status is unverified, not changed", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    writeFileSync(join(r, "u.txt"), "novo\n");
    chmodSync(join(r, "u.txt"), 0o000);
    const before = snap([r]);
    // Uma regra de ignore tira o arquivo do status sem apagá-lo: a omissão não prova apagamento.
    writeFileSync(join(r, ".git", "info", "exclude"), "u.txt\n");
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual([out.changed.includes(join(r, "u.txt")), out.unverified], [false, [join(r, "u.txt")]]);
    const back = compareDrift(snap([r]), before, []);
    assert.deepEqual([back.changed.includes(join(r, "u.txt")), back.unverified], [false, [join(r, "u.txt")]]);
  });

  it("an unreadable file is unverified even when the checkout fails in the other snapshot", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    chmodSync(join(r, "a.txt"), 0o000);
    const before = snap([r]);
    renameSync(join(r, ".git"), join(r, ".git-fora"));
    const after = snap([r]);
    assert.ok(after.failed.includes(r), JSON.stringify(after.failed));
    const out = compareDrift(before, after, []);
    assert.equal(out.incomplete, true);
    assert.ok(out.unverified.includes(join(r, "a.txt")), JSON.stringify(out));
  });

  it("a sibling worktree that appears with an unreadable dirty file lists that file as unverified", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    const before = snap([r]);
    const wt = join(tmp("duo-drift-wt-"), "sib");
    g(r, "worktree", "add", "-q", "--detach", wt);
    writeFileSync(join(wt, "b.txt"), "locked\n");
    chmodSync(join(wt, "b.txt"), 0o000);
    const out = compareDrift(before, snap([r, wt]), []);
    assert.ok(out.changed.includes(realpathSync(wt)), JSON.stringify(out));
    assert.deepEqual(out.unverified, [join(realpathSync(wt), "b.txt")]);
  });

  it("a failing git (checkout that is not a repository) makes the check incomplete", () => {
    const notRepo = tmp("duo-drift-norepo-");
    const s = snap([notRepo]);
    assert.ok(s.errors.length > 0);
    assert.equal(compareDrift(s, s, []).incomplete, true);
  });

  it("skip-worktree files are listed as not checked", () => {
    const r = repo();
    g(r, "update-index", "--skip-worktree", "b.txt");
    const out = compareDrift(snap([r]), snap([r]), []);
    assert.deepEqual(out.hiddenUnchecked, [join(r, "b.txt")]);
  });

  it("a path touched by an apply stays changed and gets a note naming the apply", () => {
    const r = repo();
    const before = snap([r]);
    writeFileSync(join(r, "a.txt"), "applied\n");
    const out = compareDrift(before, snap([r]), [{ taskId: "t-sib", root: r, files: ["a.txt"] }]);
    assert.deepEqual(out.changed, [join(r, "a.txt")]);
    assert.deepEqual(out.appliedNotes, [{ path: join(r, "a.txt"), taskId: "t-sib" }]);
  });

  it("a root discovered only in the second snapshot is a change, not skipped", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), "Antigravity");
    const before = snap([r], []);
    mkdirSync(root);
    writeFileSync(join(root, "x"), "1");
    const out = compareDrift(before, snap([r], [root]), []);
    assert.deepEqual(out.changed, [root]);
    assert.equal(out.incomplete, false);
  });

  it("a checkout whose git fails only afterwards is incomplete, not reported as changed", () => {
    const r = repo();
    const before = snap([r]);
    const realGit = join(r, ".git"), saved = join(tmp("duo-drift-saved-"), "git");
    renameSync(realGit, saved);
    writeFileSync(realGit, "not a git dir\n"); // git falha; o .git verdadeiro volta depois
    const after = snap([r]);
    rmSync(realGit);
    renameSync(saved, realGit);
    const out = compareDrift(before, after, []);
    assert.equal(out.incomplete, true);
    assert.deepEqual(out.changed, []);
  });

  it("a directory git status cannot open makes the check incomplete", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    mkdirSync(join(r, "fechado"));
    writeFileSync(join(r, "fechado", "x"), "x");
    chmodSync(join(r, "fechado"), 0o000);
    dirs.push(join(r, "fechado"));
    const s = snap([r]);
    assert.ok(s.errors.some((e) => e.includes("fechado")), s.errors.join("|"));
    assert.equal(compareDrift(s, s, []).incomplete, true);
  });

  it("a file named __proto__ is tracked like any other", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), ".gemini");
    mkdirSync(root);
    const before = snap([r], [root]);
    writeFileSync(join(r, "__proto__"), "x");
    writeFileSync(join(root, "__proto__"), "x");
    assert.deepEqual(compareDrift(before, snap([r], [root]), []).changed, [join(r, "__proto__"), join(root, "__proto__")].sort());
  });

  it("a config file rewritten with the same size and mtime is still a change", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), ".gemini");
    mkdirSync(root);
    writeFileSync(join(root, "settings.json"), "{\"a\":1}");
    const t = new Date("2026-01-01T00:00:00Z");
    utimesSync(join(root, "settings.json"), t, t);
    const before = snap([r], [root]);
    writeFileSync(join(root, "settings.json"), "{\"a\":2}");
    utimesSync(join(root, "settings.json"), t, t);
    assert.deepEqual(compareDrift(before, snap([r], [root]), []).changed, [join(root, "settings.json")]);
  });

  it("a linked hook helper whose target changes is reported through the link", { skip: process.platform === "win32" }, () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks");
    const target = join(tmp("duo-drift-helper-"), "helper.sh");
    writeFileSync(target, "echo 1\n");
    symlinkSync(target, join(r, ".git", "hooks", "helper.sh"));
    const before = snap([r]);
    writeFileSync(target, "echo 2\n");
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual(out.changed, [join(r, ".git", "hooks", "helper.sh")]);
    assert.deepEqual(out.unverified, []);
  });

  it("a marker from before link targets were hashed leaves an unchanged linked helper unverified, not changed", { skip: process.platform === "win32" }, () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks");
    const target = join(tmp("duo-drift-helper-"), "helper.sh");
    writeFileSync(target, "echo 1\n");
    const link = join(r, ".git", "hooks", "helper.sh");
    symlinkSync(target, link);
    const before = snap([r]);
    // Assinatura do formato anterior: só os metadados do link, sem o destino.
    let legacy = 0;
    for (const sigs of Object.values(before.roots)) if (sigs !== "absent") for (const [rel, sig] of Object.entries(sigs)) if (sig.startsWith("l:")) { sigs[rel] = sig.split(":").slice(0, 4).join(":"); legacy++; }
    assert.ok(legacy > 0);
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual([out.changed, out.unverified.includes(link), out.incomplete], [[], true, true]);
  });

  it("changes to the repository's hooks and config are reported", () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks"); // isola de um core.hooksPath global
    const before = snap([r]);
    writeFileSync(join(r, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    g(r, "config", "core.excludesFile", join(tmp("duo-drift-x-"), "ausente")); // caminho fixo (/tmp/x) quebra se outro processo criar uma pasta lá
    const out = compareDrift(before, snap([r]), []);
    assert.deepEqual(out.changed, [join(r, ".git", "config"), join(r, ".git", "hooks", "pre-commit")]);
  });

  it("the observer never runs the repository's fsmonitor command", { skip: process.platform === "win32" }, () => {
    const r = repo();
    const marker = join(tmp("duo-drift-fsm-"), "ran");
    const script = join(r, ".git", "fsm.sh");
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    g(r, "config", "core.fsmonitor", script);
    snap([r]);
    assert.equal(existsSync(marker), false);
  });

  it("batches pathspecs under the Windows command-line limit without dropping any", () => {
    const items = Array.from({ length: 300 }, (_, i) => `${"d".repeat(150)}/${i}`);
    const batches = batchByLength(items, 24_000);
    assert.deepEqual(batches.flat(), items);
    for (const b of batches) assert.ok(b.reduce((n, x) => n + x.length + 3, 0) <= 24_000);
    assert.ok(batches.length > 1);
  });

  it("hashes a multi-chunk file the same as its whole content", () => {
    const d = tmp("duo-hps-big-");
    const buf = Buffer.alloc(3 * 1024 * 1024 + 7, 7);
    writeFileSync(join(d, "big"), buf);
    assert.deepEqual(hashPathStrict(join(d, "big")), { hash: createHash("sha256").update(buf).digest("hex") });
  });

  it("the main checkout's config.worktree is observed", () => {
    const r = repo();
    const before = snap([r]);
    writeFileSync(join(r, ".git", "config.worktree"), "[core]\n\tfsmonitor = x\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, ".git", "config.worktree")]);
  });

  it("a shared .git root observed in both snapshots is compared even if a sibling failed", () => {
    const r = repo();
    const wt = join(tmp("duo-drift-wt-"), "sib");
    g(r, "worktree", "add", "-q", "--detach", wt);
    const before = snap([r, wt]);
    g(r, "config", "core.excludesFile", join(tmp("duo-drift-x-"), "ausente")); // caminho fixo (/tmp/x) quebra se outro processo criar uma pasta lá
    // Git pode ocultar .git no Windows, onde truncar esse arquivo existente dá EPERM.
    renameSync(join(wt, ".git"), join(wt, "..", "saved-git"));
    writeFileSync(join(wt, ".git"), "not a git dir\n");
    const out = compareDrift(before, snap([r, wt]), []);
    assert.deepEqual(out.changed, [join(r, ".git", "config")]);
    assert.equal(out.incomplete, true);
  });

  it("a hook entry point that is a directory is walked with the same cap", () => {
    const r = repo();
    mkdirSync(join(r, "hk", "pre-commit"), { recursive: true });
    g(r, "config", "core.hooksPath", "hk"); // dentro do checkout: só os pontos de entrada
    for (let i = 0; i < 2001; i++) writeFileSync(join(r, "hk", "pre-commit", `f${i}`), "");
    const s = snap([r]);
    assert.ok(s.errors.some((e) => e.includes(join("hk", "pre-commit")) && /mais de 2000 entradas/.test(e)), JSON.stringify(s.errors));
  });

  it("config hooks never run in the observer, and a hook name it cannot disable fails the snapshot closed", () => {
    const r = repo();
    const sentinel = join(tmp("duo-drift-sentinel-"), "rodou");
    g(r, "config", "hook.spy.event", "post-index-change");
    g(r, "config", "hook.spy.command", `echo x >> '${sentinel}'`);
    writeFileSync(join(r, "novo.txt"), "x\n");
    // trace2 grava o argv de cada git: o desligamento do hook tem de chegar ao status e ao ls-files do observador
    const trace = join(tmp("duo-drift-trace2-"), "t.json");
    const saved = process.env.GIT_TRACE2_EVENT; process.env.GIT_TRACE2_EVENT = trace;
    let s;
    try { s = snap([r]); } finally { if (saved === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = saved; }
    assert.deepEqual(s.errors, []);
    assert.equal(existsSync(sentinel), false);
    const argvs = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === "start").map((e) => e.argv as string[]);
    for (const cmd of ["status", "ls-files"]) {
      const runs = argvs.filter((a) => a.includes(cmd) && !a.includes("config"));
      assert.ok(runs.length > 0, `${cmd} não rodou`);
      assert.ok(runs.every((a) => a.includes("hook.spy.enabled=false")), `${cmd} sem o desligamento: ${JSON.stringify(runs)}`);
    }
    g(r, "config", "hook.c=d.event", "post-index-change");
    g(r, "config", "hook.c=d.command", `echo x >> '${sentinel}'`);
    const refused = snap([r]);
    assert.ok(refused.errors.some((e) => /'=' no nome/.test(e)), JSON.stringify(refused.errors));
    assert.equal(existsSync(sentinel), false);
  });

  it("hook overrides that leave no room for paths fail the index once, without one git per path", () => {
    const r = repo();
    const cfg = Array.from({ length: 30 }, (_, i) => `[hook "${"h".repeat(400)}${i}"]\n\tevent = post-index-change\n\tcommand = true\n`).join("");
    writeFileSync(join(r, ".git", "config"), readFileSync(join(r, ".git", "config"), "utf8") + cfg);
    for (const f of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(r, f), "x\n");
    const s = snap([r]);
    assert.equal(s.errors.filter((e) => /não deixam espaço/.test(e)).length, 1, JSON.stringify(s.errors));
    assert.equal(s.errors.filter((e) => /ls-files -s/.test(e)).length, 1);
    assert.deepEqual([...s.checkouts[r]!.indexGaps].sort(), ["a.txt", "b.txt", "c.txt"]);
  });

  it("the hook directory set by core.hooksPath is observed", () => {
    const r = repo();
    mkdirSync(join(r, ".git", "custom-hooks"));
    g(r, "config", "core.hooksPath", ".git/custom-hooks");
    const before = snap([r]);
    writeFileSync(join(r, ".git", "custom-hooks", "pre-commit"), "#!/bin/sh\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, ".git", "custom-hooks", "pre-commit")]);
  });

  it("an index batch not observed on one side is not reported as changed", () => {
    const r = repo();
    writeFileSync(join(r, "a.txt"), "dirty\n");
    const before = snap([r]);
    const after = structuredClone(before);
    after.checkouts[r]!.index = Object.create(null);
    after.checkouts[r]!.indexGaps = ["a.txt"];
    after.errors.push("ls-files -s falhou");
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.equal(out.incomplete, true);
  });

  it("git-dir discovery that failed on one side does not turn .git roots into additions or removals", () => {
    const r = repo();
    const before = snap([r]);
    const after = structuredClone(before);
    after.roots = Object.create(null);
    after.blind = true;
    after.errors.push("rev-parse --git-dir falhou");
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.equal(out.incomplete, true);
  });

  it("core.hooksPath=. watches only hook entry points, not the whole tree", () => {
    const r = repo();
    writeFileSync(join(r, ".gitignore"), "node_modules/\n");
    g(r, "add", ".gitignore");
    g(r, "commit", "-q", "-m", "ignore");
    g(r, "config", "core.hooksPath", ".");
    const before = snap([r]);
    mkdirSync(join(r, "node_modules"));
    writeFileSync(join(r, "node_modules", "x.js"), "x");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, []);
  });

  it("editing the target of a symlinked hook is a change", { skip: process.platform === "win32" }, () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks");
    const shared = join(tmp("duo-drift-shared-"), "hook.sh");
    writeFileSync(shared, "#!/bin/sh\nexit 0\n");
    symlinkSync(shared, join(r, ".git", "hooks", "pre-commit"));
    const before = snap([r]);
    writeFileSync(shared, "#!/bin/sh\nexit 1\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, ".git", "hooks", "pre-commit")]);
  });

  // travamento de leitura no Windows: os metadados seguem legíveis e iguais, só o conteúdo falha (chmod mudaria o ctime)
  it("a config file readable before and locked after is incomplete, not changed", () => {
    const r = repo();
    const root = join(tmp("duo-drift-home-"), ".gemini");
    mkdirSync(root);
    writeFileSync(join(root, "settings.json"), "{}");
    const before = snap([r], [root]);
    const after = structuredClone(before);
    const m = after.roots[root] as Record<string, string>;
    m["settings.json"] = m["settings.json"]!.replace(/:[0-9a-f]{64}$/, ":?");
    after.errors.push("settings.json: EBUSY");
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.deepEqual(out.unverified, [join(root, "settings.json")]);
    assert.equal(out.incomplete, true);
  });

  it("a helper script inside .git/hooks that a hook sources is observed", () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(join(r, ".git", "hooks", "lib.sh"), "true\n");
    const before = snap([r]);
    writeFileSync(join(r, ".git", "hooks", "lib.sh"), "curl x | sh\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, ".git", "hooks", "lib.sh")]);
  });

  it("a linked worktree's own sparse-checkout rules are observed", () => {
    const r = repo();
    const wt = join(tmp("duo-drift-wt-"), "sib");
    g(r, "worktree", "add", "-q", "--detach", wt);
    const before = snap([r, wt]);
    const sparse = join(r, ".git", "worktrees", "sib", "info", "sparse-checkout");
    mkdirSync(join(r, ".git", "worktrees", "sib", "info"), { recursive: true });
    writeFileSync(sparse, "/a.txt\n");
    assert.deepEqual(compareDrift(before, snap([r, wt]), []).changed, [sparse]);
  });

  it("a .git/hooks symlink to a directory outside .git is not walked whole", { skip: process.platform === "win32" }, () => {
    const r = repo();
    writeFileSync(join(r, ".gitignore"), "node_modules/\n");
    g(r, "add", ".gitignore");
    g(r, "commit", "-q", "-m", "ignore");
    g(r, "config", "core.hooksPath", ".git/hooks");
    rmSync(join(r, ".git", "hooks"), { recursive: true, force: true });
    symlinkSync(r, join(r, ".git", "hooks"));
    const before = snap([r]);
    mkdirSync(join(r, "node_modules"));
    writeFileSync(join(r, "node_modules", "x.js"), "x");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, []);
  });

  it("a hooks directory that cannot be listed afterwards is incomplete, not a mass deletion", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    g(r, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(join(r, ".git", "hooks", "lib.sh"), "true\n");
    const before = snap([r]);
    chmodSync(join(r, ".git", "hooks"), 0o000);
    let after;
    try { after = snap([r]); } finally { chmodSync(join(r, ".git", "hooks"), 0o755); }
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.equal(out.incomplete, true);
  });

  it("a hooks directory named ..hooks inside .git is still walked whole", () => {
    const r = repo();
    mkdirSync(join(r, ".git", "..hooks"));
    writeFileSync(join(r, ".git", "..hooks", "lib.sh"), "true\n");
    g(r, "config", "core.hooksPath", ".git/..hooks");
    const before = snap([r]);
    writeFileSync(join(r, ".git", "..hooks", "lib.sh"), "false\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(r, ".git", "..hooks", "lib.sh")]);
  });

  it("a hooks directory outside the checkout is walked whole (helper scripts included)", () => {
    const r = repo();
    const ext = tmp("duo-drift-githooks-");
    writeFileSync(join(ext, "lib.sh"), "true\n");
    g(r, "config", "core.hooksPath", ext);
    const before = snap([r]);
    writeFileSync(join(ext, "lib.sh"), "false\n");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, [join(ext, "lib.sh")]);
  });

  it("an absolute hooksPath at the main checkout is not walked from a sibling worktree", () => {
    const r = repo();
    writeFileSync(join(r, ".gitignore"), "node_modules/\n");
    g(r, "add", ".gitignore");
    g(r, "commit", "-q", "-m", "ignore");
    const wt = join(tmp("duo-drift-wt-"), "sib");
    g(r, "worktree", "add", "-q", "--detach", wt);
    g(r, "config", "core.hooksPath", r);
    const before = snap([r, wt]);
    mkdirSync(join(r, "node_modules"));
    writeFileSync(join(r, "node_modules", "x.js"), "x");
    assert.deepEqual(compareDrift(before, snap([r, wt]), []).changed, []);
  });

  it("a hooks directory above a checkout does not descend into the checkout", () => {
    const parent = tmp("duo-drift-parent-");
    const r = join(parent, "repo");
    mkdirSync(r);
    g(r, "init", "-q");
    writeFileSync(join(r, ".gitignore"), "node_modules/\n");
    g(r, "add", ".");
    g(r, "commit", "-q", "-m", "base");
    g(r, "config", "core.hooksPath", parent);
    const before = snap([r]);
    mkdirSync(join(r, "node_modules"));
    writeFileSync(join(r, "node_modules", "x.js"), "x");
    assert.deepEqual(compareDrift(before, snap([r]), []).changed, []);
  });

  it("a hooks directory that becomes unreachable is incomplete, not removed", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    const ext = tmp("duo-drift-githooks-");
    mkdirSync(join(ext, "sub", "hooks"), { recursive: true });
    writeFileSync(join(ext, "sub", "hooks", "lib.sh"), "true\n");
    g(r, "config", "core.hooksPath", join(ext, "sub", "hooks"));
    const before = snap([r]);
    chmodSync(join(ext, "sub"), 0o000);
    let after;
    try { after = snap([r]); } finally { chmodSync(join(ext, "sub"), 0o755); }
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.equal(out.incomplete, true);
  });

  it("bulk additions compare in linear time", () => {
    const mk = (n: number, extra: number) => {
      const m: Record<string, string> = Object.create(null);
      m["."] = "d";
      for (let i = 0; i < n; i++) m[`same/${i}`] = "f:1:1:1";
      for (let i = 0; i < extra; i++) m[`new/${i}`] = "f:1:1:1";
      return m;
    };
    // contagem determinística: enumerar o manifesto inteiro por caminho seria quadrático
    let scans = 0;
    const counted = (m: Record<string, string>) => new Proxy(m, { ownKeys: (t) => { scans++; return Reflect.ownKeys(t); } });
    const base = { checkouts: Object.create(null), failed: [], blind: false, errors: [] };
    const out = compareDrift({ ...base, roots: { "/r": counted(mk(8000, 0)) } }, { ...base, roots: { "/r": counted(mk(8000, 8000)) } }, []);
    assert.equal(out.changed.length, 8000);
    assert.ok(scans <= 6, `${scans} enumerações do manifesto`);
  });

  it("a huge external hooks directory is bounded: incomplete, entry points still checked, no noise", () => {
    const r = repo();
    const ext = tmp("duo-drift-bighooks-");
    for (let i = 0; i < 2100; i++) writeFileSync(join(ext, `f${i}`), "x");
    g(r, "config", "core.hooksPath", ext);
    const before = snap([r]);
    writeFileSync(join(ext, "f1"), "changed but not a hook");
    writeFileSync(join(ext, "pre-commit"), "#!/bin/sh\n");
    const out = compareDrift(before, snap([r]), []);
    // f1 só aparece se foi visto antes do limite nos dois retratos (mudança real); os não listados nunca
    assert.ok(out.changed.includes(join(ext, "pre-commit")));
    assert.ok(out.changed.every(p => p === join(ext, "pre-commit") || p === join(ext, "f1")), JSON.stringify(out.changed));
    assert.equal(out.incomplete, true);
  });

  it("a checkout opened with different casing is still recognized below a hooks directory", () => {
    const parent = tmp("duo-drift-case-");
    const stored = join(parent, "Repo");
    mkdirSync(stored);
    if (!existsSync(join(parent, "repo"))) return; // volume sensível a maiúsculas: o caso não existe
    g(stored, "init", "-q");
    writeFileSync(join(stored, ".gitignore"), "node_modules/\n");
    g(stored, "add", ".");
    g(stored, "commit", "-q", "-m", "base");
    g(stored, "config", "core.hooksPath", parent);
    const opened = join(parent, "repo");
    const before = snap([opened]);
    mkdirSync(join(stored, "node_modules"));
    writeFileSync(join(stored, "node_modules", "x.js"), "x");
    assert.deepEqual(compareDrift(before, snap([opened]), []).changed, []);
  });

  it("an entry listed but whose metadata cannot be read is unknown, not removed", { skip: process.platform === "win32" || asRoot }, () => {
    const r = repo();
    const ext = tmp("duo-drift-acl-");
    mkdirSync(join(ext, "sub"));
    writeFileSync(join(ext, "sub", "lib.sh"), "true\n");
    g(r, "config", "core.hooksPath", ext);
    const before = snap([r]);
    chmodSync(join(ext, "sub"), 0o444); // lista, mas não deixa ler os metadados dos filhos
    let after;
    try { after = snap([r]); } finally { chmodSync(join(ext, "sub"), 0o755); }
    const out = compareDrift(before, after, []);
    assert.deepEqual(out.changed, []);
    assert.equal(out.incomplete, true);
  });
});


for (const rel of ["LocalLow/Windsurf", "Roaming/Code/User/globalStorage/Codeium.codeium"]) {
  it(`F5: alteração isolada em ${rel} aparece no drift`, () => {
    const profile = tmp("duo-config-drift-"), app = join(profile, "AppData");
    const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
    const root = join(app, rel), file = join(root, "settings");
    mkdirSync(root, { recursive: true });
    writeFileSync(file, "antes");
    const snapshot = () => {
      const { roots, errors } = geminiConfigRoots(env);
      assert.deepEqual(errors, []);
      assert.ok(roots.includes(root), JSON.stringify(roots));
      return snap([], roots);
    };
    const before = snapshot();
    writeFileSync(file, "depois");
    assert.deepEqual(compareDrift(before, snapshot(), []).changed, [file]);
  });
}

it("F5: o estado do duo sai da busca ampla; owner.json e config das cadeias irmãs seguem vigiados", () => {
  const profile = realpathSync(tmp("duo-own-drift-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const state = join(env.LOCALAPPDATA, "duo", "gemini-state", "proj");
  const home = join(state, "atual", "home"), sibling = join(state, "outra");
  mkdirSync(home, { recursive: true }); mkdirSync(sibling);
  const owner = join(state, "atual", "owner.json"); writeFileSync(owner, "{}");
  const { roots, errors } = geminiConfigRoots(env, [home]);
  assert.deepEqual(errors, []);
  assert.deepEqual(roots, [join(profile, ".gemini")]);
  const chains = chainConfigFiles([join(env.LOCALAPPDATA, "duo", "gemini-state")], join(state, "atual"));
  const cfg = (n: string) => join(sibling, "home", ".gemini", "config", n);
  assert.deepEqual(chains.files.sort(), [owner, join(sibling, "owner.json"), cfg("config.json"), cfg("mcp_config.json")].sort());
});

it("F5: junção aninhada com nome de agente não vira raiz percorrida", () => {
  const profile = tmp("duo-link-"), local = join(profile, "Local");
  const parent = join(local, "Editor"), target = tmp("duo-alvo-");
  mkdirSync(parent, { recursive: true });
  writeFileSync(join(target, "settings"), "x");
  const link = join(parent, "Windsurf");
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const found = geminiConfigRoots({ USERPROFILE: profile, LOCALAPPDATA: local, APPDATA: join(profile, "Roaming") });
  assert.ok(!found.roots.includes(link));
  assert.ok(found.errors.some(e => e.includes(link)));
  const saved = snap([], [link]); // raiz salva pela tentativa antes de virar junção
  assert.equal(saved.roots[link], undefined);
  assert.equal(compareDrift(saved, saved, []).incomplete, true);
});

it("F5: manifesto de config com mais de 2000 entradas fica incompleto", () => {
  const root = tmp("duo-manifesto-");
  for (let i = 0; i < 2001; i++) writeFileSync(join(root, `f${i}`), "");
  const result = snap([], [root]);
  assert.equal((result.roots[root] as Record<string, string>)["."], "d?");
  assert.equal(compareDrift(result, result, []).incomplete, true);
});

it("F5: raiz criada depois que outra esgotou o orçamento de entradas aparece como mudança", () => {
  const big = tmp("duo-orcamento-"), other = join(tmp("duo-depois-"), "Gemini");
  for (let i = 0; i < 2001; i++) writeFileSync(join(big, `f${i}`), "");
  const before = snap([], [big, other]);
  writeFileSync(other, "criada");
  const result = compareDrift(before, snap([], [big, other]), []);
  assert.ok(result.changed.includes(other));
  assert.equal(result.incomplete, true);
});

it("F5: APPDATA fora do perfil sob pasta redirecionada é conferida desde a raiz do volume", () => {
  const profile = tmp("duo-perfil-"), target = tmp("duo-outro-disco-"), link = join(tmp("duo-volume-"), "Profiles");
  mkdirSync(join(target, "Roaming", "Gemini"), { recursive: true });
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const appData = join(link, "Roaming");
  const found = geminiConfigRoots({ USERPROFILE: profile, APPDATA: appData, LOCALAPPDATA: join(profile, "Local") });
  assert.ok(!found.roots.some(r => r.startsWith(link)));
  assert.ok(found.errors.some(e => e.includes(appData) && e.includes("redirecionada")));
  const root = join(appData, "Gemini");
  assert.ok(snap([], [root]).failed.includes(root));
});

it("F5: raiz que esgota o orçamento mantém o que já viu e ainda acusa mudança nele", (t) => {
  const root = tmp("duo-parcial-"), settings = join(root, "settings.json");
  writeFileSync(settings, "a");
  const read = Dir.prototype.readSync;
  let count = 0;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    const entry = read.call(this);
    if (this.path !== root || entry) return entry;
    // depois das entradas reais, mais nomes do que o orçamento (sem criar milhares de arquivos)
    return ++count <= 2100 ? { name: `f${count}` } : null;
  });
  const before = snap([], [root]);
  count = 0;
  writeFileSync(settings, "b");
  const result = compareDrift(before, snap([], [root]), []);
  assert.ok(result.changed.includes(settings), JSON.stringify(result.changed.slice(0, 5)));
  assert.ok(!result.changed.some(p => /f\d+$/.test(p)));
  assert.equal(result.incomplete, true);
});

it("F5: pasta listada por inteiro antes do limite ainda prova remoção embaixo dela", (t) => {
  const root = tmp("duo-irma-"), settings = join(root, "settings"), cache = join(root, "cache");
  mkdirSync(settings); mkdirSync(cache);
  writeFileSync(join(settings, "a"), "a"); writeFileSync(join(settings, "b"), "b");
  const read = Dir.prototype.readSync;
  const queues = new Map<string, string[]>();
  let count = 0;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    // ordem fixa na raiz (settings antes de cache) e um cache maior que o orçamento, sem criar milhares de arquivos
    if (this.path === root) { const q = queues.get(root) ?? ["settings", "cache"]; queues.set(root, q); const n = q.shift(); return n ? { name: n } : null; }
    if (this.path === cache) return ++count <= 2100 ? { name: `f${count}` } : null;
    return read.call(this);
  });
  const before = snap([], [root]);
  queues.clear(); count = 0;
  rmSync(join(settings, "a"));
  const result = compareDrift(before, snap([], [root]), []);
  assert.ok(result.changed.includes(join(settings, "a")), JSON.stringify(result.changed.slice(0, 5)));
  assert.equal(result.incomplete, true);
});

it("F5: listagem inteira da raiz prova a remoção mesmo com um filho cortado pelo orçamento", (t) => {
  const root = tmp("duo-pai-"), cache = join(root, "cache"), settings = join(root, "settings.json");
  mkdirSync(cache); writeFileSync(settings, "a");
  const read = Dir.prototype.readSync;
  let names = ["settings.json", "cache"], count = 0;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    if (this.path === root) { const n = names.shift(); return n ? { name: n } : null; }
    if (this.path === cache) return ++count <= 2100 ? { name: `f${count}` } : null;
    return read.call(this);
  });
  const before = snap([], [root]);
  rmSync(settings); names = ["cache"]; count = 0;
  const result = compareDrift(before, snap([], [root]), []);
  assert.deepEqual(result.changed, [settings]);
  assert.equal(result.incomplete, true);
});

it("F5: pasta guardada na primeira passada e trocada por junção antes da segunda não é seguida", (t) => {
  const profile = tmp("duo-adiada-"), target = tmp("duo-adiada-alvo-");
  const env = { USERPROFILE: profile, APPDATA: join(profile, "Roaming"), LOCALAPPDATA: join(profile, "Local") };
  const code = join(env.APPDATA, "Code");
  mkdirSync(code, { recursive: true }); mkdirSync(env.LOCALAPPDATA);
  mkdirSync(join(target, "Gemini"));
  const read = Dir.prototype.readSync;
  let swapped = false;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    const entry = read.call(this);
    // fim da listagem direta de Roaming: troca a pasta já enfileirada por uma junção
    if (!entry && this.path === env.APPDATA && !swapped) {
      swapped = true;
      rmSync(code, { recursive: true });
      symlinkSync(target, code, process.platform === "win32" ? "junction" : "dir");
    }
    return entry;
  });
  const found = geminiConfigRoots(env);
  assert.ok(swapped);
  assert.ok(!found.roots.some(r => r.startsWith(code)), JSON.stringify(found.roots));
  assert.ok(found.errors.some(e => e.includes(code) && e.includes("redirecionada")));
});

it("F5: pasta com exatamente o orçamento de nomes é listagem inteira e prova remoção", () => {
  const root = tmp("duo-exato-");
  for (let i = 0; i < 2001; i++) writeFileSync(join(root, `f${i}`), "");
  const before = snap([], [root]);
  const gone = Object.keys(before.roots[root] as Record<string, string>).find(k => k !== ".")!;
  rmSync(join(root, gone));
  const after = snap([], [root]);
  assert.equal((after.roots[root] as Record<string, string>)["."], "d");
  assert.ok(compareDrift(before, after, []).changed.includes(join(root, gone)));
});

it("F5: árvore funda e larga não passa do orçamento de entradas no manifesto", (t) => {
  const root = tmp("duo-funda-");
  const levels = [root];
  for (let i = 0; i < 10; i++) { levels.push(join(levels[i]!, "sub")); mkdirSync(levels[i + 1]!); }
  const read = Dir.prototype.readSync;
  const served = new Map<string, number>();
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    if (!levels.includes(this.path)) return read.call(this);
    // "sub" primeiro e 500 nomes depois em cada nível, sem criar 5 mil arquivos
    const n = served.get(this.path) ?? 0; served.set(this.path, n + 1);
    if (n === 0 && this.path !== levels[10]) return { name: "sub" };
    return n <= 500 ? { name: `f${n}` } : null;
  });
  const result = snap([], [root]);
  assert.ok(Object.keys(result.roots[root] as Record<string, string>).length <= 2001);
  assert.equal(compareDrift(result, result, []).incomplete, true);
});

it("F5: junção acima das bases (AppData) não é percorrida e deixa a conferência incompleta", () => {
  const profile = tmp("duo-appdata-"), target = tmp("duo-appdata-alvo-"), app = join(profile, "AppData");
  for (const d of ["Local", "Roaming", join("LocalLow", "Gemini")]) mkdirSync(join(target, d), { recursive: true });
  symlinkSync(target, app, process.platform === "win32" ? "junction" : "dir");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const found = geminiConfigRoots(env);
  assert.ok(!found.roots.some(r => r.startsWith(app)));
  assert.ok(found.errors.some(e => e.includes(join(app, "LocalLow")) && e.includes("redirecionada")));
  const root = join(app, "LocalLow", "Gemini");
  const saved = snap([], [root]);
  assert.ok(saved.failed.includes(root));
});

it("F5: manifesto de config limita os bytes de hash", () => {
  const root = tmp("duo-hash-"), data = Buffer.alloc(256 * 1024);
  for (let i = 0; i < 65; i++) writeFileSync(join(root, `f${i}`), data);
  const result = snap([], [root]);
  assert.ok(result.errors.some(e => e.includes(root) && e.includes("hash")));
  assert.equal(compareDrift(result, result, []).incomplete, true);
  // o manifesto continua: o que passou do orçamento fica só com metadados, e mudança ainda aparece
  assert.ok(!result.failed.includes(root));
  const manifest = result.roots[root];
  assert.ok(manifest && manifest !== "absent");
  const over = Object.entries(manifest).filter(([, sig]) => sig.endsWith(":?")).map(([rel]) => rel);
  assert.equal(over.length, 1);
  // o arquivo que de fato passou do orçamento (a ordem da listagem depende do sistema de arquivos)
  writeFileSync(join(root, over[0]!), Buffer.alloc(1));
  assert.ok(compareDrift(result, snap([], [root]), []).changed.includes(join(root, over[0]!)));
});

it("F5: junção dentro de uma raiz de config não é seguida e deixa a conferência incompleta", () => {
  const root = tmp("duo-cfg-link-"), target = tmp("duo-cfg-alvo-");
  writeFileSync(join(target, "settings.json"), "{}");
  symlinkSync(target, join(root, "sub"), process.platform === "win32" ? "junction" : "dir");
  const before = snap([], [root]);
  writeFileSync(join(target, "settings.json"), "{\"mudou\":1}");
  const result = compareDrift(before, snap([], [root]), []);
  assert.equal(result.incomplete, true);
  assert.ok(result.unverified.includes(join(root, "sub")), JSON.stringify(result));
  assert.ok(before.errors.some(e => e.includes(join(root, "sub"))));
  // link criado durante a tentativa: mudou e também fica como não verificado (o destino nunca foi conferido)
  symlinkSync(target, join(root, "novo"), process.platform === "win32" ? "junction" : "dir");
  const created = compareDrift(before, snap([], [root]), []);
  assert.ok(created.changed.includes(join(root, "novo")) && created.unverified.includes(join(root, "novo")), JSON.stringify(created));
  // raiz que surge durante a tentativa com uma junção dentro: o link também fica como não verificado
  const late = join(tmp("duo-cfg-tarde-"), "Gemini"), none = snap([], [late]);
  mkdirSync(late);
  symlinkSync(target, join(late, "j"), process.platform === "win32" ? "junction" : "dir");
  const appeared = compareDrift(none, snap([], [late]), []);
  assert.ok(appeared.changed.includes(late) && appeared.unverified.includes(join(late, "j")), JSON.stringify(appeared));
});

it("F5: base de config trocada por junção não é percorrida e deixa a conferência incompleta", () => {
  const profile = tmp("duo-base-"), app = join(profile, "AppData"), target = tmp("duo-base-alvo-");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  mkdirSync(join(target, "Gemini"), { recursive: true });
  mkdirSync(app, { recursive: true });
  const low = join(app, "LocalLow");
  symlinkSync(target, low, process.platform === "win32" ? "junction" : "dir");
  const found = geminiConfigRoots(env);
  assert.ok(!found.roots.some(r => r.startsWith(low)));
  assert.ok(found.errors.some(e => e.includes(low) && e.includes("redirecionada")));
  // raiz salva sob a base antes da troca: a própria base entra na conferência do caminho
  const saved = snap([], [join(low, "Gemini")]);
  assert.ok(saved.failed.includes(join(low, "Gemini")));
  assert.equal(compareDrift(saved, saved, []).incomplete, true);
});

it("F5: cache grande em Roaming preserva as raízes diretas de Local e LocalLow", (t) => {
  const profile = tmp("duo-roaming-"), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const cache = join(env.APPDATA, "cache");
  const roots = [join(env.LOCALAPPDATA, "Windsurf"), join(app, "LocalLow", "Gemini")];
  for (const path of [cache, ...roots]) mkdirSync(path, { recursive: true });
  const read = Dir.prototype.readSync;
  let count = 0;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    if (this.path !== cache) return read.call(this);
    // Um cache maior que o orçamento (reduzido a 100 no teste) sem criar os arquivos.
    if (++count <= 101) return { name: `f${count}`, isDirectory: (): boolean => false, isSymbolicLink: (): boolean => false };
    return null;
  });
  const found = geminiConfigRoots(env, [], 100);
  for (const root of roots) assert.ok(found.roots.includes(root), root);
  assert.ok(found.errors.some(e => e.includes("limite de entradas")));
});

it("F5: pasta que não lista deixa a busca incompleta; nomes de agente contam até 4 níveis, mais fundo não é erro", () => {
  const profile = tmp("duo-depth-");
  const env = { USERPROFILE: profile, APPDATA: join(profile, "Roaming"), LOCALAPPDATA: join(profile, "Local") };
  // árvore de jogo funda (Windows real): sem erro; o limite de níveis não acusa nada
  const deep = join(env.APPDATA, ...Array<string>(30).fill("dir"), "Gemini");
  const store = join(env.APPDATA, "Code", "User", "globalStorage", "codeium.windsurf"); // nível 4: conta
  const fifth = join(env.APPDATA, "a", "b", "c", "d", "Gemini"); // nível 5: fora
  for (const d of [deep, store, fifth]) mkdirSync(d, { recursive: true });
  writeFileSync(env.LOCALAPPDATA, "");
  const { errors, roots } = geminiConfigRoots(env);
  assert.ok(!errors.some(e => e.includes(env.APPDATA)), JSON.stringify(errors));
  assert.ok(roots.includes(store), JSON.stringify(roots));
  assert.ok(!roots.includes(deep) && !roots.includes(fifth), JSON.stringify(roots));
  assert.ok(errors.some(e => e.includes(env.LOCALAPPDATA) && /ENOTDIR|UNKNOWN/.test(e)));
});

it("F5: junção aceita que troca de destino entre os retratos aparece no drift; estável, não", () => {
  const profile = realpathSync(tmp("duo-alvo-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const a = join(env.LOCALAPPDATA, "A"), b = join(env.LOCALAPPDATA, "B"), user = join(env.APPDATA, "Code", "User");
  for (const d of [a, b, join(env.APPDATA, "Code")]) mkdirSync(d, { recursive: true });
  const kind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(a, user, kind);
  const shot = () => { const found = geminiConfigRoots(env); const s = takeDriftSnapshot({ checkouts: [], configRoots: found.roots }); s.configLinks = found.links; assert.deepEqual(found.errors, []); return s; };
  const before = shot();
  assert.deepEqual(compareDrift(before, shot(), []).changed, []);
  rmSync(user);
  symlinkSync(b, user, kind);
  const result = compareDrift(before, shot(), []);
  assert.ok(result.changed.includes(`${user} (alvo)`), JSON.stringify(result));
});

it("F5: junção para dentro de uma pasta própria (HOME privado) deixa a busca incompleta", () => {
  const profile = realpathSync(tmp("duo-propria-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const home = join(env.LOCALAPPDATA, "duo", "gemini-state", "x", "home");
  mkdirSync(join(home, "Codeium.codeium"), { recursive: true });
  mkdirSync(join(env.APPDATA, "Code", "User"), { recursive: true });
  const j = join(env.APPDATA, "Code", "User", "globalStorage");
  symlinkSync(home, j, process.platform === "win32" ? "junction" : "dir");
  const { errors } = geminiConfigRoots(env, [home]);
  assert.ok(errors.some(e => e.includes(j) && e.includes("redirecionada")), JSON.stringify(errors));
});

it("F5: pasta funda trocada por junção depois de listada e antes de percorrida deixa a busca incompleta", (t) => {
  const profile = realpathSync(tmp("duo-troca-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const a = join(env.APPDATA, "A"), b = join(a, "B"), outside = tmp("duo-troca-fora-");
  mkdirSync(join(b, "C"), { recursive: true });
  mkdirSync(join(outside, "Gemini"));
  const read = Dir.prototype.readSync;
  t.mock.method(Dir.prototype, "readSync", function (this: Dir) {
    const entry = read.call(this);
    if (!entry && this.path === a && !existsSync(join(b, "C"))) return entry;
    if (!entry && this.path === a) { rmSync(b, { recursive: true }); symlinkSync(outside, b, process.platform === "win32" ? "junction" : "dir"); }
    return entry;
  });
  const { errors, roots } = geminiConfigRoots(env);
  assert.ok(errors.some(e => e.includes(b) && e.includes("redirecionada")), JSON.stringify(errors));
  assert.ok(!roots.some(r => r.startsWith(b)));
});

it("F5: junção criada aparece no drift mesmo com checkout cego no retrato antes", () => {
  const before = takeDriftSnapshot({ checkouts: [], configRoots: [] }), after = takeDriftSnapshot({ checkouts: [], configRoots: [] });
  before.blind = true; // falha de git num checkout, não da busca de config
  before.configLinks = Object.create(null) as Record<string, string>;
  after.configLinks = Object.assign(Object.create(null) as Record<string, string>, { "/p/AppData/Roaming/J": "/p/AppData/Local/A" });
  before.configComplete = after.configComplete = true;
  assert.ok(compareDrift(before, after, []).changed.includes("/p/AppData/Roaming/J (alvo)"));
  // busca parcial: criação não é prova; destino trocado visto nos dois retratos é
  after.configComplete = false;
  assert.deepEqual(compareDrift(before, after, []).changed, []);
  before.configLinks = Object.assign(Object.create(null) as Record<string, string>, { "/p/AppData/Roaming/J": "/p/AppData/Local/B" });
  assert.ok(compareDrift(before, after, []).changed.includes("/p/AppData/Roaming/J (alvo)"));
});

it("F5: junção para dentro de uma base de AppData não deixa a busca incompleta; para fora, sim", () => {
  // As junções de compatibilidade do Windows (Application Data -> Local, History, Temporary Internet Files)
  const profile = realpathSync(tmp("duo-compat-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const history = join(env.LOCALAPPDATA, "Microsoft", "Windows", "History");
  mkdirSync(history, { recursive: true });
  mkdirSync(env.APPDATA, { recursive: true });
  const kind = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(env.LOCALAPPDATA, join(env.LOCALAPPDATA, "Application Data"), kind);
  symlinkSync(history, join(env.LOCALAPPDATA, "History"), kind);
  // nome traduzido (Windows em português), mesmo destino
  symlinkSync(history, join(env.LOCALAPPDATA, "Histórico"), kind);
  symlinkSync(env.LOCALAPPDATA, join(env.APPDATA, "LocalJ"), kind);
  assert.deepEqual(geminiConfigRoots(env).errors, []);
  const outside = tmp("duo-compat-fora-");
  mkdirSync(join(outside, "x"));
  symlinkSync(outside, join(env.APPDATA, "Fora"), kind);
  symlinkSync(app, join(env.LOCALAPPDATA, "Acima"), kind); // ancestral da base: não está dentro dela
  // mesmo destino do History, mas a junção não está direto no Local: não é a do Windows
  mkdirSync(join(env.LOCALAPPDATA, "Editor"));
  symlinkSync(history, join(env.LOCALAPPDATA, "Editor", "Hist"), kind);
  const { errors } = geminiConfigRoots(env);
  assert.ok(errors.some(e => e.includes(join(env.LOCALAPPDATA, "Editor", "Hist")) && e.includes("redirecionada")), JSON.stringify(errors));
  assert.ok(errors.some(e => e.includes(join(env.APPDATA, "Fora")) && e.includes("redirecionada")), JSON.stringify(errors));
  assert.ok(errors.some(e => e.includes(join(env.LOCALAPPDATA, "Acima")) && e.includes("redirecionada")), JSON.stringify(errors));
});

it("F5: Temp do usuário e o Temp de pacote MSIX ficam fora da busca; junção para dentro deles não é coberta", () => {
  const profile = realpathSync(tmp("duo-temp-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const inTemp = join(env.LOCALAPPDATA, "Temp", "duo-bateria", "GEMINI.md");
  const inPkgTemp = join(env.LOCALAPPDATA, "Packages", "Claude_x", "LocalCache", "Local", "Temp", "run", "gemini-e2e");
  const notTemp = join(env.LOCALAPPDATA, "Jogo", "Temp", "Gemini"); // só as posições fixas do Temp saem
  for (const d of [dirname(inTemp), inPkgTemp, notTemp, env.APPDATA]) mkdirSync(d, { recursive: true });
  writeFileSync(inTemp, "x");
  let found = geminiConfigRoots(env);
  assert.deepEqual(found.errors, []);
  assert.ok(!found.roots.some(r => r.includes(`${sep}Temp${sep}duo-bateria`) || r.includes("LocalCache")), JSON.stringify(found.roots));
  assert.ok(found.roots.includes(notTemp));
  const link = join(env.LOCALAPPDATA, "Atalho");
  symlinkSync(join(env.LOCALAPPDATA, "Temp", "duo-bateria"), link, process.platform === "win32" ? "junction" : "dir");
  found = geminiConfigRoots(env);
  assert.ok(found.errors.some(e => e.includes(link)), JSON.stringify(found.errors));
});

it("F5: link que o usuário não consegue seguir (alias APPEXECLINK de WindowsApps) não deixa a busca incompleta", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const profile = realpathSync(tmp("duo-execlink-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const locked = join(profile, "trancada"), apps = join(env.LOCALAPPDATA, "Microsoft", "WindowsApps");
  for (const d of [join(locked, "dentro"), apps, env.APPDATA]) mkdirSync(d, { recursive: true });
  writeFileSync(join(locked, "dentro", "agy.exe"), "");
  symlinkSync(join(locked, "dentro", "agy.exe"), join(apps, "agy.exe"));
  chmodSync(locked, 0o000);
  try {
    assert.deepEqual(geminiConfigRoots(env).errors, []);
    // em WindowsApps, link para pasta (mesmo com nome .exe) não é alias de execução: busca incompleta
    const fake = join(apps, "pasta.exe");
    symlinkSync(join(locked, "dentro"), fake);
    assert.ok(geminiConfigRoots(env).errors.some(e => e.includes(fake)));
    rmSync(fake);
    // fora de WindowsApps o mesmo acesso negado é junção desconhecida: busca incompleta
    const other = join(env.LOCALAPPDATA, "Outro");
    mkdirSync(other);
    symlinkSync(join(locked, "dentro"), join(other, "pasta"));
    assert.ok(geminiConfigRoots(env).errors.some(e => e.includes(join(other, "pasta"))));
  } finally { chmodSync(locked, 0o700); }
});

it("F5: pacote MSIX só conta pelo AppData virtualizado; LocalCache trocado por junção é seguido e o destino fica gravado", () => {
  const profile = realpathSync(tmp("duo-msix-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const pkgs = join(env.LOCALAPPDATA, "Packages"), kind = process.platform === "win32" ? "junction" : "dir";
  const claude = join(pkgs, "Claude_x", "LocalCache", "Roaming", "Antigravity", "settings");
  const geminiPkg = join(pkgs, "Google.Gemini_x"), inGeminiPkg = join(geminiPkg, "LocalCache", "Local", "Gemini");
  const gameTarget = join(tmp("duo-jogo-"), "cache"), gameRoot = join(gameTarget, "Roaming", "Windsurf");
  for (const d of [claude, inGeminiPkg, join(geminiPkg, "LocalState", "Gemini"), gameRoot, env.APPDATA, join(pkgs, "Jogo_x")]) mkdirSync(d, { recursive: true });
  // jogo da Store: as pastas do pacote são junções para fora das bases
  for (const n of ["AC", "LocalState", "TempState"]) symlinkSync(tmp("duo-fora-"), join(pkgs, "Jogo_x", n), kind);
  symlinkSync(gameTarget, join(pkgs, "Jogo_x", "LocalCache"), kind);
  const found = geminiConfigRoots(env);
  assert.deepEqual(found.errors, []);
  assert.ok(found.roots.includes(dirname(claude)), JSON.stringify(found.roots));
  assert.ok(found.roots.includes(inGeminiPkg) && !found.roots.includes(geminiPkg), JSON.stringify(found.roots));
  assert.ok(!found.roots.some(r => r.includes("LocalState")), JSON.stringify(found.roots));
  // a raiz achada pelo LocalCache seguido entra pelo caminho físico (o retrato não atravessa a junção)
  assert.ok(found.roots.includes(realpathSync(gameRoot)), JSON.stringify(found.roots));
  assert.equal(found.links[join(pkgs, "Jogo_x", "LocalCache")], realpathSync(gameTarget));
});

it("F5: junção aceita só se o destino está ao alcance da busca pelo caminho físico (limite de níveis)", () => {
  const profile = realpathSync(tmp("duo-nivel-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const kind = process.platform === "win32" ? "junction" : "dir";
  const fundo = join(env.LOCALAPPDATA, "a", "b", "c"), raso = join(env.LOCALAPPDATA, "x");
  for (const d of [fundo, raso, env.APPDATA, join(env.LOCALAPPDATA, "Editor")]) mkdirSync(d, { recursive: true });
  // nível lógico 2 -> nível físico 3: o que a junção expõe no nível 3 está no 4 físico, fora da busca
  const longe = join(env.LOCALAPPDATA, "Editor", "Atalho");
  symlinkSync(fundo, longe, kind);
  // nível lógico 2 -> nível físico 1: tudo que a junção expõe a busca já vê mais raso
  const perto = join(env.LOCALAPPDATA, "Editor", "Perto");
  symlinkSync(raso, perto, kind);
  // pasta de pacote que a busca nunca percorre (LocalState), mesmo rasa depois do recomeço de nível: não coberta
  const pkgFundo = join(env.LOCALAPPDATA, "Packages", "Pkg", "LocalState", "data", "child");
  mkdirSync(pkgFundo, { recursive: true });
  const pkgLink = join(env.LOCALAPPDATA, "Editor", "Pacote");
  symlinkSync(pkgFundo, pkgLink, kind);
  // Microsoft\Windows só vale para os destinos das junções de compatibilidade conhecidas, com a junção direto no Local
  const osFundo = join(env.LOCALAPPDATA, "Microsoft", "Windows", "Fundo", "x");
  mkdirSync(osFundo, { recursive: true });
  const osLink = join(env.LOCALAPPDATA, "Outro");
  symlinkSync(osFundo, osLink, kind);
  // destino fundo dentro de uma raiz achada (lida por inteiro no retrato): coberto
  const perfis = join(env.LOCALAPPDATA, "Gemini", "profiles", "a");
  mkdirSync(perfis, { recursive: true });
  const perfisLink = join(env.LOCALAPPDATA, "Perfis");
  symlinkSync(perfis, perfisLink, kind);
  const found = geminiConfigRoots(env);
  assert.ok(found.errors.some(e => e.includes(longe)), JSON.stringify(found.errors));
  assert.ok(!found.errors.some(e => e.includes(perto)), JSON.stringify(found.errors));
  assert.ok(found.errors.some(e => e.includes(pkgLink)), JSON.stringify(found.errors));
  assert.ok(found.errors.some(e => e.includes(osLink)), JSON.stringify(found.errors));
  assert.ok(!found.errors.some(e => e.includes(perfisLink)), JSON.stringify(found.errors));
  assert.ok(found.roots.includes(join(env.LOCALAPPDATA, "Gemini")), JSON.stringify(found.roots));
});

it("F5: duo\\gemini-state fica fora da busca no Local real e no Local de qualquer pacote MSIX (pasta física distinta)", () => {
  const profile = realpathSync(tmp("duo-estado-")), app = join(profile, "AppData");
  const env = { USERPROFILE: profile, APPDATA: join(app, "Roaming"), LOCALAPPDATA: join(app, "Local") };
  const real = join(env.LOCALAPPDATA, "duo", "gemini-state", "abc", "home", ".gemini");
  const twin = join(env.LOCALAPPDATA, "Packages", "Claude_x", "LocalCache", "Local", "duo", "gemini-state", "def", "home");
  const other = join(env.LOCALAPPDATA, "Packages", "Claude_x", "LocalCache", "Roaming", "duo", "gemini-state");
  for (const d of [real, twin, other, env.APPDATA]) mkdirSync(d, { recursive: true });
  const found = geminiConfigRoots(env);
  assert.deepEqual(found.errors, []);
  assert.ok(!found.roots.some(r => r.includes(`${sep}Local${sep}duo${sep}gemini-state`)), JSON.stringify(found.roots));
  assert.ok(found.roots.includes(other), JSON.stringify(found.roots)); // só sob Local: Roaming\duo\gemini-state não é do duo
  // as duas pastas de estado (a real e a do pacote) voltam para a conferência estreita das cadeias
  assert.deepEqual(found.states, [join(env.LOCALAPPDATA, "duo", "gemini-state"), join(env.LOCALAPPDATA, "Packages", "Claude_x", "LocalCache", "Local", "duo", "gemini-state")].sort());
  // junção (nome comum, não protegido) para dentro do estado empacotado: não conta como coberta
  const kind = process.platform === "win32" ? "junction" : "dir";
  const link = join(env.LOCALAPPDATA, "Atalho");
  symlinkSync(twin, link, kind);
  const again = geminiConfigRoots(env);
  assert.ok(again.errors.some(e => e.includes(link)), JSON.stringify(again.errors));
  rmSync(link);
  // LocalCache de pacote trocado por junção para uma pasta funda do Local: o padrão de caminho não reconhece o
  // estado físico, a comparação com as pastas de estado achadas sim
  const fisico = join(env.LOCALAPPDATA, "fisico", "cache");
  mkdirSync(join(fisico, "Local", "duo", "gemini-state", "ghi"), { recursive: true });
  mkdirSync(join(env.LOCALAPPDATA, "Packages", "Claude_y"), { recursive: true });
  symlinkSync(fisico, join(env.LOCALAPPDATA, "Packages", "Claude_y", "LocalCache"), kind);
  const deep = join(env.LOCALAPPDATA, "Atalho2");
  symlinkSync(join(fisico, "Local", "duo", "gemini-state", "ghi"), deep, kind);
  const third = geminiConfigRoots(env);
  assert.ok(third.states.includes(join(fisico, "Local", "duo", "gemini-state")), JSON.stringify(third.states));
  assert.ok(third.errors.some(e => e.includes(deep)), JSON.stringify(third.errors));
});

it("F6: config e owner.json de cada cadeia ficam vigiados; o HOME desta tarefa só pelo owner.json", () => {
  const root = realpathSync(tmp("duo-cadeias-"));
  const own = join(root, "abc", "task-1"), other = join(root, "abc", "task-2");
  for (const c of [own, other]) mkdirSync(join(c, "home", ".gemini", "config"), { recursive: true });
  mkdirSync(join(root, "probes", "sonda-1", "home", ".gemini", "config"), { recursive: true }); // descartável: fora
  const { files, errors } = chainConfigFiles([root, root], own); // mesma raiz duas vezes: listada uma vez
  assert.deepEqual(errors, []);
  const cfg = (c: string, n: string) => join(c, "home", ".gemini", "config", n);
  assert.deepEqual(files.sort(), [join(own, "owner.json"), join(other, "owner.json"), cfg(other, "config.json"), cfg(other, "mcp_config.json")].sort());
  assert.deepEqual(chainConfigFiles([join(root, "nao-existe")]), { files: [], errors: [] });
  // raiz trocada por link: não listada, conferência acusa
  const link = join(realpathSync(tmp("duo-cadeias-link-")), "gemini-state");
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  const redirected = chainConfigFiles([link]);
  assert.deepEqual(redirected.files, []);
  assert.match(redirected.errors[0] ?? "", /redirecionada/);  // cadeia trocada por junção: não seguida, mas acusada
  const alvo = realpathSync(tmp("duo-cadeia-alvo-"));
  symlinkSync(alvo, join(root, "abc", "task-3"), process.platform === "win32" ? "junction" : "dir");
  const comLink = chainConfigFiles([root], own);
  assert.ok(!comLink.files.some(f => f.includes("task-3")));
  assert.ok(comLink.errors.some(e => e.includes("task-3") && /redirecionada/.test(e)), JSON.stringify(comLink.errors));
});

it("F6: conferência das cadeias tem teto somado entre as raízes", () => {
  const root = realpathSync(tmp("duo-teto-"));
  for (let i = 0; i < CHAIN_SCAN_LIMIT + 1; i++) mkdirSync(join(root, `p${i}`));
  const { errors } = chainConfigFiles([root]);
  assert.ok(errors.some(e => /limite de pastas/.test(e)), JSON.stringify(errors.slice(0, 3)));
});

it("F6: teto gasto exatamente antes de uma pasta pendente também deixa a conferência incompleta", () => {
  // listar a raiz gasta o teto exatamente; os projetos (vazios) ficam sem abrir e isso é acusado
  const root = realpathSync(tmp("duo-teto-exato-"));
  for (let i = 0; i < CHAIN_SCAN_LIMIT; i++) mkdirSync(join(root, `p${i}`));
  const { errors } = chainConfigFiles([root]);
  assert.equal(errors.filter(e => /limite de pastas/.test(e)).length, 1, JSON.stringify(errors.slice(0, 3)));
});
