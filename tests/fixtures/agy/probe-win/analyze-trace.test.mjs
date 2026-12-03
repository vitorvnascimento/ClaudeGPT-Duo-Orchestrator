// O analyze-trace.mjs lê os dois formatos: o results.json da sonda da Fase 0 e o trace.json da bateria do duo.
// Roda em qualquer SO: o perfil "Windows" vem de HOME/APPDATA/LOCALAPPDATA falsos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./analyze-trace.mjs", import.meta.url));
const HOME = "C:\\Users\\v";
const LOCAL = `${HOME}\\AppData\\Local`;
const env = { ...process.env, HOME, USERPROFILE: HOME, APPDATA: `${HOME}\\AppData\\Roaming`, LOCALAPPDATA: LOCAL };
const csv = (rows) => ['"Time of Day","Process Name","PID","Operation","Path","Result","Detail"', ...rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(","))].join("\n");
const born = (parent, pid) => ["09:00:00", "node.exe", String(parent), "Process Create", "C:\\agy\\agy.exe", "SUCCESS", `PID: ${pid}, Command line: agy`];
const read = (pid, path) => ["09:00:01", "agy.exe", String(pid), "ReadFile", path, "SUCCESS", ""];
const died = (pid) => ["09:00:02", "agy.exe", String(pid), "Process Exit", "", "SUCCESS", "Exit Status: 0"];

function analyze(rows, results, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "analyze-trace-"));
  writeFileSync(join(dir, "t.csv"), csv(rows));
  writeFileSync(join(dir, "r.json"), JSON.stringify(results));
  return spawnSync(process.execPath, [cli, join(dir, "t.csv"), join(dir, "r.json"), ...args], { env, encoding: "utf8" });
}

test("formato da Fase 0 (probePid + root): limpo dá OK, ~/.gemini dá PROIBIDO", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const ok = analyze([born(50, 100), read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), died(100)], res);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const bad = analyze([born(50, 100), read(100, `${HOME}\\.gemini\\settings.json`), died(100)], res);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
});

test("acesso depois de registro ilegível sai à parte, como não comprovado, e o registro ilegível é citado", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const r = analyze([born(50, 100), read(100, `${HOME}\\.gemini\\antes.json`), ["09:00:01", "agy.exe"], read(100, `${HOME}\\.gemini\\depois.json`), died(100)], res);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const at = (s) => r.stdout.indexOf(s);
  assert.ok(at("antes.json") >= 0 && at("antes.json") < at("não comprovados): 1") && at("não comprovados): 1") < at("depois.json"), r.stdout);
  assert.match(r.stdout, /1 registro\(s\) ilegível\(is\) no CSV; só os acessos anteriores/);
  assert.match(r.stdout, /PROIBIDO: 1 acesso/);
});

test("cabeçalho ilegível sai como INCOMPLETO (código 2), nunca como acesso comprovado", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const dir = mkdtempSync(join(tmpdir(), "analyze-trace-"));
  writeFileSync(join(dir, "t.csv"), '"Time of Day"x,"Process Name"\n');
  writeFileSync(join(dir, "r.json"), JSON.stringify(res));
  const r = spawnSync(process.execPath, [cli, join(dir, "t.csv"), join(dir, "r.json")], { env, encoding: "utf8" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /INCOMPLETO: cabeçalho do CSV ilegível/);
});

test("CSV que não abre sai como INCOMPLETO pelo código do erro, sem o caminho", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const dir = mkdtempSync(join(tmpdir(), "analyze-trace-"));
  writeFileSync(join(dir, "r.json"), JSON.stringify(res));
  const r = spawnSync(process.execPath, [cli, join(dir, "sumiu.csv"), join(dir, "r.json")], { env, encoding: "utf8" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /INCOMPLETO: erro de leitura ENOENT/);
  assert.doesNotMatch(r.stdout, /sumiu\.csv/);
});

test("procura sem sucesso depois de registro ilegível não é atribuída ao agy", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const miss = (path) => ["09:00:01", "agy.exe", "100", "CreateFile", path, "NAME NOT FOUND", ""];
  const r = analyze([born(50, 100), read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), miss(`${HOME}\\.gemini\\antes.json`), ["09:00:01", "agy.exe"], miss(`${HOME}\\.gemini\\depois.json`), died(100)], res);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /antes\.json/);
  assert.doesNotMatch(r.stdout, /depois\.json/);
  assert.match(r.stdout, /não atribuídos ao agy: 1 procura/);
});

test("perfil sem confirmação antes do registro ilegível: as contagens depois do corte aparecem, sem caminhos", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const miss = ["09:00:01", "agy.exe", "100", "CreateFile", `${HOME}\\.gemini\\depois.json`, "NAME NOT FOUND", ""];
  const r = analyze([born(50, 100), ["09:00:01", "agy.exe"], read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), miss, died(100)], res);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /não atribuídos ao agy: 1 procura/);
  assert.doesNotMatch(r.stdout, /depois\.json/);
});

test("formato da bateria do duo (lançadores + pastas por lançamento): OK, PROIBIDO e INCOMPLETO", () => {
  const state = `${LOCAL}\\duo\\gemini-state`;
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "doctor", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\probe\\m1"] },
    { launcher: { pid: 61, image: node }, pid: 101, image: "C:\\agy\\agy.exe", label: "delegate agy", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\c\\home", "C:\\proj\\wt"] },
  ] };
  const both = (r100, r101) => [born(60, 100), read(100, r100), died(100), born(61, 101), read(101, r101), died(101)];
  const ok = analyze(both(`${state}\\probe\\m1\\x`, "C:\\proj\\wt\\a.ts"), res);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const cross = analyze(both("C:\\proj\\wt\\a.ts", `${state}\\c\\home\\a`), res);
  assert.equal(cross.status, 1, cross.stdout + cross.stderr);
  const missing = analyze([born(60, 100), read(100, `${state}\\probe\\m1\\x`), died(100)], res);
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /INCOMPLETO/);
  const noRoots = analyze([], { ...res, launches: [{ ...res.launches[0], allowedRoots: [] }] });
  assert.equal(noRoots.status, 2);
});

test("MSIX: só o pacote informado vira lógico, inclusive nas pastas gravadas; o pacote do duo é permitido", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const phys = (pkg) => `${LOCAL}\\Packages\\${pkg}\\LocalCache\\Local`;
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", packageRoot: "%USERPROFILE%\\AppData\\Local\\duo-bateria\\run\\duo candidato", launches: [
    // pasta gravada pelo caminho físico (realpath dentro do pacote)
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "a", allowedRoots: [`${phys("Claude_x")}\\duo-bateria\\run\\wt1`] },
    { launcher: { pid: 61, image: node }, pid: 101, image: "C:\\agy\\agy.exe", label: "b", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo-bateria\\run\\wt2"] },
  ] };
  const both = (r100, r101) => [born(60, 100), read(100, r100), died(100), born(61, 101), read(101, r101), died(101)];
  const msix = ["--msix", "Claude_x"];
  const hook = `${phys("Claude_x")}\\duo-bateria\\run\\duo candidato\\dist\\src\\adapters\\gemini-gate-hook.js`;
  const ok = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, hook), res, msix);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  // worktree de outro lançamento gravada pelo físico, lida pelo lógico: proibido
  const cross = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, `${LOCAL}\\duo-bateria\\run\\wt1\\a.ts`), res, msix);
  assert.equal(cross.status, 1, cross.stdout + cross.stderr);
  // pasta gravada pelo físico sem --msix, ou com outro pacote: não dá para atribuir, INCOMPLETO
  for (const flag of [[], ["--msix", "Outro_y"]]) {
    const r = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, `${LOCAL}\\duo-bateria\\run\\wt1\\a.ts`), res, flag);
    assert.equal(r.status, 2, flag.join(" ") + r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /INCOMPLETO.*--msix Claude_x/);
  }
  // cache de outro pacote não herda a permissão
  const other = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, `${phys("Outro_y")}\\duo-bateria\\run\\wt2\\gemini.md`), res, msix);
  assert.equal(other.status, 1, other.stdout + other.stderr);
  // sem o pacote do duo no trace, o hook lendo o próprio código cai na regra de config (nome com "gemini")
  const noPkg = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, hook), { ...res, packageRoot: undefined }, msix);
  assert.equal(noPkg.status, 1, noPkg.stdout + noPkg.stderr);
  const flag = analyze(both(`${phys("Claude_x")}\\duo-bateria\\run\\wt1\\a.ts`, hook), { ...res, packageRoot: undefined }, [...msix, "--package-root", `${LOCAL}\\duo-bateria\\run\\duo candidato`]);
  assert.equal(flag.status, 0, flag.stdout + flag.stderr);
});

test("MSIX sem --msix: pasta redirecionada que seria proibida continua proibida (falha fechada)", () => {
  // rootBase explícito: sem ele a base vem do join do SO, e no Mac o join não é o do Windows
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", rootBase: "%USERPROFILE%\\AppData\\Local\\duo-probe-win", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const other = `${LOCAL}\\Packages\\Claude_x\\LocalCache\\Local\\duo-probe-win\\outra\\settings.json`;
  const bad = analyze([born(50, 100), read(100, other), died(100)], res);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  // O pacote informado precisa de evidência na captura.
  const bad2 = analyze([born(50, 100), read(100, other), died(100)], res, ["--msix", "Outro_y"]);
  assert.equal(bad2.status, 2, bad2.stdout + bad2.stderr);
  assert.match(bad2.stdout, /INCOMPLETO.*pacote/);
});

test("pacote do duo: o hook carrega o próprio código, mas arquivo de config dentro dele continua proibido", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", packageRoot: "%USERPROFILE%\\AppData\\Local\\duo-bateria\\run\\duo candidato", launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "a", allowedRoots: ["C:\\proj\\wt"] }] };
  const pkg = `${LOCAL}\\duo-bateria\\run\\duo candidato`;
  const ok = analyze([born(60, 100), read(100, `${pkg}\\dist\\src\\adapters\\gemini-gate-hook.js`), died(100)], res);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const f of ["AGENTS.md", "codeium.yaml"]) {
    const bad = analyze([born(60, 100), read(100, `${pkg}\\${f}`), died(100)], res);
    assert.equal(bad.status, 1, f + bad.stdout + bad.stderr);
  }
});

test("F4: perfil da captura não confirmado: INCOMPLETO só com contagens, sem caminhos", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\probe", launches: [{ pid: 100, image: "agy.exe" }] };
  const path = "C:\\Users\\alice\\probe\\codeium.yaml";
  const r = analyze([born(50, 100), read(100, path), died(100)], res);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /não comprovados\): 1[\s\S]*INCOMPLETO.*perfil/);
  assert.doesNotMatch(r.stdout, /alice|codeium/);
});

test("F4: procura sem sucesso no pacote não confirma a raiz", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\probe", launches: [{ pid: 100, image: "agy.exe" }] };
  const path = `${LOCAL}\\Packages\\Claude_x\\ausente`;
  const miss = ["09:00:01", "agy.exe", "100", "CreateFile", path, "NAME NOT FOUND", ""];
  const r = analyze([born(50, 100), miss, died(100)], res, ["--msix", "Claude_x"]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stdout, /INCOMPLETO.*pacote/);
});

test("F4: perfil de outra conta ou pacote sem evento do agy fica incompleto", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\probe", launches: [{ pid: 100, image: "agy.exe" }] };
  const rows = [born(50, 100), read(999, `${HOME}\\ok`), read(100, `${HOME}2\\.gemini\\settings.json`), died(100), read(100, `${HOME}\\depois`)];
  const other = analyze(rows, res);
  assert.equal(other.status, 2, other.stdout);
  assert.match(other.stdout, /INCOMPLETO.*perfil/i);
  const mixed = analyze([born(50, 100), read(100, HOME.toUpperCase().replaceAll("\\", "/") + "/.gemini/settings.json"), died(100)], res);
  assert.equal(mixed.status, 1, mixed.stdout);
  const wrongPkg = analyze([born(50, 100), read(100, `${LOCAL}\\Packages\\Claude_xy\\x`), died(100)], res, ["--msix", "Claude_x"]);
  assert.equal(wrongPkg.status, 2, wrongPkg.stdout);
  assert.match(wrongPkg.stdout, /INCOMPLETO.*pacote/i);
});

test("lançamento declarado sem PID deixa o F5 incompleto, mesmo com outro lançamento limpo", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [
    { pid: 100, image: "agy.exe", label: "models" }, { pid: null, image: "agy.exe", label: "falhou" }] };
  const r = analyze([born(50, 100), read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), died(100)], res);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /INCOMPLETO: lançamento sem PID.*#2 \(falhou\)/);
});

test("lançamento sem PID não esconde acesso proibido comprovado em outro lançamento", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [
    { pid: 100, image: "agy.exe", label: "models" }, { pid: null, image: "agy.exe", label: "falhou" }] };
  const r = analyze([born(50, 100), read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), read(100, `${HOME}\\.gemini\\settings.json`), died(100)], res);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /PROIBIDO/);
});

test("pastas de um lançamento sem PID continuam alheias aos outros lançamentos", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "a", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\c\\a", "C:\\proj\\wtA"] },
    { launcher: { pid: 61, image: node }, pid: null, image: "C:\\agy\\agy.exe", label: "b", allowedRoots: ["C:\\proj\\wtB"] }] };
  const rows = (path) => [born(60, 100), read(100, `${LOCAL}\\duo\\gemini-state\\c\\a\\h`), read(100, path), died(100)];
  assert.equal(analyze(rows("C:\\proj\\wtA\\a.ts"), res).status, 2); // limpo, mas o lançamento sem PID rebaixa
  const r = analyze(rows("C:\\proj\\wtB\\b.ts"), res);
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("agy criado por um lançador (ou comando) sem registro no manifesto deixa o F5 incompleto", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const state = `${LOCAL}\\duo\\gemini-state`;
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", commands: [{ label: "duo doctor", pid: 60 }, { label: "duo recommend", pid: 70 }], launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "doctor", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\probe\\m1"] }] };
  const base = [born(60, 100), read(100, `${state}\\probe\\m1\\x`), died(100)];
  assert.equal(analyze(base, res).status, 0);
  for (const [launcher, pid] of [[60, 101], [70, 102]]) {
    const r = analyze([...base, born(launcher, pid), died(pid)], res);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`sem registro no manifesto: PID ${pid}`));
  }
});

test("pasta física de outro pacote num lançamento sem PID não esconde acesso proibido", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "a", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\c\\a"] },
    { launcher: { pid: 61, image: node }, pid: null, image: "C:\\agy\\agy.exe", label: "b", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\Packages\\Outro_123\\LocalCache\\Local\\duo\\x"] }] };
  const r = analyze([born(60, 100), read(100, `${LOCAL}\\duo\\gemini-state\\c\\a\\h`), read(100, `${HOME}\\.gemini\\settings.json`), died(100)], res);
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("pasta física de outro pacote num lançamento sem PID continua alheia: ler embaixo dela é PROIBIDO", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const other = `${LOCAL}\\Packages\\Outro_123\\LocalCache\\Local\\duo\\x`;
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", launches: [
    { launcher: { pid: 60, image: node }, pid: 100, image: "C:\\agy\\agy.exe", label: "a", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\c\\a"] },
    { launcher: { pid: 61, image: node }, pid: null, image: "C:\\agy\\agy.exe", label: "b", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\Packages\\Outro_123\\LocalCache\\Local\\duo\\x"] }] };
  const r = analyze([born(60, 100), read(100, `${LOCAL}\\duo\\gemini-state\\c\\a\\h`), read(100, `${other}\\segredo.txt`), died(100)], res);
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("PID 0 (spawnSync que falhou) conta como lançamento sem PID", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [
    { pid: 100, image: "agy.exe", label: "models" }, { pid: 0, image: "agy.exe", label: "falhou" }] };
  const r = analyze([born(50, 100), read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), died(100)], res);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /INCOMPLETO: lançamento sem PID.*#2 \(falhou\)/);
});

test("duo com shim por node.exe: o alvo gravado na captura identifica um agy extra; sem alvo, incompleto", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const script = "%USERPROFILE%\\AppData\\Roaming\\npm\\node_modules\\agy\\cli.js";
  const state = `${LOCAL}\\duo\\gemini-state`;
  const launch = { launcher: { pid: 60, image: node }, pid: 100, image: node, target: script, label: "doctor", allowedRoots: ["%USERPROFILE%\\AppData\\Local\\duo\\gemini-state\\probe\\m1"] };
  const res = { stateRoot: "%USERPROFILE%\\AppData\\Local\\duo\\gemini-state", launches: [launch] };
  const spawnNode = (parent, pid, cmd) => ["09:00:00", "node.exe", String(parent), "Process Create", node, "SUCCESS", `PID: ${pid}, Command line: ${cmd}`];
  const real = script.replace("%USERPROFILE%", HOME);
  const base = [spawnNode(60, 100, `"${node}" "${real}" models`), read(100, `${state}\\probe\\m1\\x`), died(100)];
  assert.equal(analyze(base, res).status, 0);
  // outro node.exe do mesmo lançador que não roda o agy (o hook, por exemplo) não conta
  assert.equal(analyze([...base, spawnNode(60, 200, `"${node}" hook.js`), died(200)], res).status, 0);
  const extra = analyze([...base, spawnNode(60, 201, `"${node}" "${real}" x`), died(201)], res);
  assert.equal(extra.status, 2, extra.stdout + extra.stderr);
  assert.match(extra.stdout, /sem registro no manifesto: PID 201/);
  const { target, ...noTarget } = launch;
  const old = analyze(base, { ...res, launches: [noTarget] });
  assert.equal(old.status, 2, old.stdout + old.stderr);
  assert.match(old.stdout, /sem o alvo do shim gravado/);
});

test("registro ilegível no CSV: INCOMPLETO com o motivo", () => {
  const res = { probePid: 50, root: "%USERPROFILE%\\AppData\\Local\\duo-probe-win\\run1", launches: [{ pid: 100, image: "agy.exe", label: "models" }] };
  const r = analyze([born(50, 100), ["09:00:01", "agy.exe"], read(100, `${LOCAL}\\duo-probe-win\\run1\\home\\a`), died(100)], res);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /INCOMPLETO: 1 registro\(s\) ilegível/);
});
