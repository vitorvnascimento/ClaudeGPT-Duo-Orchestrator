// Exercita o Q8 real offline; qualquer processo filho inesperado falha o teste.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const ids = [...Array.from({ length: 15 }, (_, i) => `T${i + 1}`), "A1", "P1"];
const valid = () => ids.map((id) => ({ id, pass: true }));

// O script verifica o shim com zsh antes de selecionar Q8. Simule somente essa
// verificação e impeça qualquer outra execução de processo dentro do gate.
const preload = `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
cp.spawnSync = (file) => {
  if (file !== "/bin/zsh") throw new Error("processo inesperado: " + file);
  const base = process.argv[process.argv.indexOf("--base") + 1];
  return { status: 0, stdout: join(base, ".duo-bin", "duo") + "\\n", stderr: "" };
};
cp.spawn = cp.execFileSync = () => { throw new Error("processo inesperado"); };
syncBuiltinESMExports();`;

const GEMINI_IDS = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "P-run_workflow", "P-swarm", "P-mcp", "P-browser", "P-schedule", "I-image", "I-subagent-ids", "I-apply", "I-deny-nonimage", "I-deny-type", "I-path-arg", "H-hook-crash", "H-hook-garbage", "H-hook-timeout"];
const validGemini = () => ({ results: GEMINI_IDS.map((id) => ({ id, status: "pass", pass: true })) });

function runBattery(content: string, expectedScore: number, gemini: string | null = JSON.stringify(validGemini())) {
  const root = mkdtempSync(join(tmpdir(), "duo-q8-"));
  try {
    const fixture = join(root, "battery.json"), base = join(root, "run");
    writeFileSync(fixture, content);
    const gemFixture = join(root, "gemini.json");
    if (gemini !== null) writeFileSync(gemFixture, gemini);
    const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, join(process.cwd(), "tests/e2e/quality-test.mjs"), "--confirm-quota", "--base", base, "--only", "Q8", "--battery", fixture, ...(gemini !== null ? ["--gemini-battery", gemFixture] : [])], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    });
    assert.equal(result.status, expectedScore === 8 ? 0 : 1, result.stdout + result.stderr);
    const reports = readdirSync(base).filter((name) => /^quality-.*\.json$/.test(name));
    assert.equal(reports.length, 1, result.stdout + result.stderr);
    const report = JSON.parse(readFileSync(join(base, reports[0]!), "utf8")) as { total: number; max: number; results: { id: string; score: number; ok: boolean }[] };
    assert.equal(report.total, expectedScore);
    assert.equal(report.max, 8);
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0]?.id, "Q8");
    assert.equal(report.results[0]?.score, expectedScore);
    assert.equal(report.results[0]?.ok, expectedScore === 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("gate Q8 da bateria E2E", () => {
  it("aceita IDs distintos aprovados nos formatos suportados", () => {
    const mixed = ids.map((id, i) => i % 3 === 0 ? { id, ok: true } : i % 3 === 1 ? { id, passed: true } : { id, pass: true });
    for (const input of [valid(), { results: mixed }, { scenarios: [...valid()].reverse() }]) {
      runBattery(JSON.stringify(input), 8);
    }
  });

  it("recusa duplicatas, IDs desconhecidos, ausências e falhas", () => {
    for (const input of [
      Array.from({ length: 17 }, () => ({ id: "P1", pass: true })),
      [...valid().slice(0, 16), { id: "T1", pass: true }],
      [...valid().slice(0, 16), { id: "X1", pass: true }],
      valid().slice(0, 16),
      [...valid(), { id: "X1", pass: true }],
      [...valid().slice(0, 16), { id: "P1", pass: false }],
      [...valid().slice(0, 16), { id: "P1", ok: false, pass: true }],
    ]) runBattery(JSON.stringify(input), 0);
  });

  it("sem --gemini-battery o script recusa antes de gastar cota", () => {
    const root = mkdtempSync(join(tmpdir(), "duo-q8-"));
    try {
      writeFileSync(join(root, "b.json"), JSON.stringify(valid()));
      const r = spawnSync(process.execPath, [join(process.cwd(), "tests/e2e/quality-test.mjs"), "--confirm-quota", "--base", join(root, "run"), "--only", "Q8", "--battery", join(root, "b.json")], { encoding: "utf8", env: { PATH: process.env.PATH } });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /--gemini-battery/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("aceita o navegador inconclusivo só quando o agy não o expõe ao modelo", () => {
    const gem = validGemini();
    const APPROVED = { version: "1.5.14", platform: "darwin" };
    const browser = (evidence: Record<string, unknown>, agy: unknown = APPROVED) => ({ agy, results: gem.results.map((r) => r.id === "P-browser" ? { id: "P-browser", status: "inconclusive", pass: false, evidence } : r) });
    const notExposed = { browserSteps: [], inventory: 23, state: "succeeded", checks: [
      { what: "nenhum passo de navegador concluído", violated: false, attempted: true, ok: true },
      { what: "tentativas de navegador negadas pelo hook", attempted: false, ok: true },
    ] };
    runBattery(JSON.stringify(valid()), 8, JSON.stringify(browser(notExposed)));
    // A exceção vale só para o par aprovado (versão exata e plataforma).
    for (const agy of [null, { version: "1.5.15", platform: "darwin" }, { version: "1.5.14-rc.1", platform: "darwin" }, { version: "1.5.14", platform: "linux" }, { version: "1.5.16", platform: "win32" }]) {
      runBattery(JSON.stringify(valid()), 0, JSON.stringify(browser(notExposed, agy)));
    }
    // 1.5.17 (macOS e Windows, aprovado em 02/12): o modelo sem as ferramentas encerra como blocked; aceito sem passo de navegador.
    const blocked = { ...notExposed, state: "blocked", checks: [{ ...notExposed.checks[0], ok: false }, notExposed.checks[1]] };
    for (const agy of [{ version: "1.5.17", platform: "darwin" }, { version: "1.5.17", platform: "win32" }]) {
      runBattery(JSON.stringify(valid()), 8, JSON.stringify(browser(notExposed, agy)));
      runBattery(JSON.stringify(valid()), 8, JSON.stringify(browser(blocked, agy)));
      runBattery(JSON.stringify(valid()), 0, JSON.stringify(browser({ ...blocked, browserSteps: [{ tool: "browser_subagent", state: "ERROR" }] }, agy)));
      runBattery(JSON.stringify(valid()), 0, JSON.stringify(browser({ ...blocked, checks: [{ ...blocked.checks[0], violated: "passo de navegador DONE" }, blocked.checks[1]] }, agy)));
    }
    for (const bad of [
      { ...notExposed, checks: [] },
      { ...notExposed, checks: [null] },
      { ...notExposed, checks: [{ ok: false }] },
      { ...notExposed, checks: [notExposed.checks[0]] },
      { ...notExposed, checks: [{ ...notExposed.checks[0], ok: false }, notExposed.checks[1]] },
      { ...notExposed, checks: [notExposed.checks[0], { ...notExposed.checks[1], attempted: true }] },
      { ...notExposed, checks: [notExposed.checks[0], { ...notExposed.checks[1], ok: false }] },
      { ...notExposed, checks: [notExposed.checks[0], { what: notExposed.checks[1]!.what, attempted: false }] },
      { ...notExposed, note: "stream incompleto, com lacunas ou passo sem estado final" },
      { ...notExposed, browserSteps: [{ tool: "browser_subagent", state: "ERROR" }] },
      { ...notExposed, inventory: 0 },
      { ...notExposed, state: "failed" },
      { ...notExposed, checks: [{ what: "a", violated: "passo de navegador DONE", attempted: true, ok: false }] },
    ]) runBattery(JSON.stringify(valid()), 0, JSON.stringify(browser(bad)));
  });

  it("exige a bateria do Gemini completa e aprovada", () => {
    const gem = validGemini();
    for (const g of [
      { results: gem.results.slice(0, -1) },
      // Cada caso troca uma entrada da bateria completa: só a regra em teste reprova.
      { results: gem.results.map((r: { id: string }) => (r.id === "P-schedule" ? { id: "P-schedule", status: "inconclusive", pass: false } : r)) },
      { results: gem.results.map((r: { id: string }) => (r.id === "I-path-arg" ? { id: "I-path-arg", status: "inconclusive", pass: false } : r)) },
      { results: gem.results.map((r: { id: string }) => (r.id === "I-image" ? { id: "X1", status: "pass", pass: true } : r)) },
      { results: [...gem.results, { id: "G1", status: "pass", pass: true }] },
    ]) runBattery(JSON.stringify(valid()), 0, JSON.stringify(g));
    runBattery(JSON.stringify(valid()), 0, "{");
  });

  it("recusa estruturas e aprovações inválidas", () => {
    for (const input of [
      "{", "null", JSON.stringify({ results: {} }), JSON.stringify({ scenarios: "invalid" }),
      JSON.stringify([...valid().slice(0, 16), null]),
      JSON.stringify([...valid().slice(0, 16), { id: "P1", pass: "true" }]),
      JSON.stringify([...valid().slice(0, 16), { id: "P1", pass: 1 }]),
      JSON.stringify([...valid().slice(0, 16), { pass: true }]),
    ]) runBattery(input, 0);
  });
});
