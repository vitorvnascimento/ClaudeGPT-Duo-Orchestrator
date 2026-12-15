// Roteador, doctor e limpeza de estado com o gemini presente.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { parseAgyModels, type Catalog } from "../src/adapters/catalog.js";
import { loadConfig } from "../src/config.js";
import { packageRoot } from "../src/paths.js";
import { liveAvailability, recommend, type AvailabilityFn } from "../src/orchestration/router.js";
import { doctor, formatDoctor } from "../src/cli/doctor.js";
import { quotaStates, saveQuota } from "../src/orchestration/quota.js";
import { saveGeminiImageQuota } from "../src/orchestration/gemini-image.js";
import { Store } from "../src/state/store.js";
import { adaptiveCatalog } from "./adaptive-catalog.js";
import { CLI, baseRequest, fakeAgyCommand, makeSandbox, withFakeAgyPath, type Sandbox } from "./helpers.js";

const FAKE_AGY = join(packageRoot(), "tests", "fixtures", "fake-agy.mjs");
let sb: Sandbox | undefined;
afterEach(() => { sb?.cleanup(); sb = undefined; });
const allUp: AvailabilityFn = () => ({ available: true, reasons: [] });
const withGemini: Catalog = { ...adaptiveCatalog, providers: { ...adaptiveCatalog.providers, gemini: { ok: true, source: "agy models", tools: [], models: parseAgyModels("gemini-4-argon-high\tA\ngemini-3.8-flash-low\tF\n") } } };

describe("roteador com gemini", () => {
  it("router ignores gemini when disabled", () => {
    sb = makeSandbox();
    const r = recommend(new Store(sb.root), loadConfig(sb.root), { kind: "implement", tags: [], risk: "medium", brain: null }, allUp, withGemini);
    assert.notEqual(r.decision.executor, "gemini");
    assert.ok(!JSON.stringify(r).includes("gemini-4-argon-high"));
  });
  it("adaptive recommendation never picks an unverified gemini even when enabled and cataloged", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const r = recommend(new Store(sb.root), loadConfig(sb.root), { kind: "implement", tags: [], risk: "low", brain: null }, allUp, withGemini);
    assert.notEqual(r.decision.executor, "gemini");
  });
  it("write-task recommendation skips agy planners (the adapter refuses them); read-only may suggest them", () => {
    const include = ["gemini:gemini-pro-orchestrator-neon", "gemini:gemini-4-argon-medium"];
    sb = makeSandbox({ executors: { gemini: { enabled: true } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } }, routing: { include } });
    const cat: Catalog = { ...adaptiveCatalog, providers: { ...adaptiveCatalog.providers, gemini: { ok: true, source: "agy models", tools: [], models: parseAgyModels("gemini-pro-orchestrator-neon\tP\ngemini-4-argon-medium\tA\n") } } };
    const pick = (kind: "implement" | "review") => recommend(new Store(sb!.root), loadConfig(sb!.root), { kind, tags: [], risk: "low", brain: null }, allUp, cat);
    const w = JSON.stringify(pick("implement"));
    assert.doesNotMatch(w, /gemini-pro-orchestrator-neon \(P\)|gemini\/gemini-pro-orchestrator/);
    assert.match(w, /melhor candidato: gemini\/gemini-4-argon-medium/);
    assert.match(JSON.stringify(pick("review")), /gemini\/gemini-pro-orchestrator-neon/);
  });
});

describe("CLI com gemini", () => {
  // O agy falso é um .mjs com shebang: no Windows não roda como executável (e o gemini é bloqueado lá de qualquer forma).
  it("doctor shows a gemini section (json and text) and never runs agy in headless mode", { skip: process.platform === "win32" }, () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    const env = { ...sb.env, PATH: `${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}` };
    const text = spawnSync(process.execPath, [CLI, "doctor"], { cwd: sb.root, env, encoding: "utf8" });
    assert.doesNotMatch(text.stderr, /Cannot read properties/);
    assert.match(text.stdout, /\[gemini\][\s\S]*verificada: não/);
    assert.match(text.stdout, /login: subscription/);
    const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { cwd: sb.root, env, encoding: "utf8" });
    const report = JSON.parse(r.stdout) as { providers: Record<string, { installed?: boolean; version?: string; sandbox?: { ok: boolean } }> };
    assert.equal(report.providers.gemini?.version, "1.5.3", r.stdout.slice(0, 400));
    assert.ok("sandbox" in (report.providers.gemini ?? {}));
    assert.equal(sb.log().filter((e) => e.cmd === "agy-run").length, 0);
  });
  it("gemini-state prune rejects an empty --older-than", () => {
    sb = makeSandbox();
    const r = spawnSync(process.execPath, [CLI, "gemini-state", "prune", "--older-than", " "], { cwd: sb.root, env: sb.env, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /older-than/);
  });

  it("gemini-state prune runs and reports what it removed", () => {
    sb = makeSandbox();
    const r = spawnSync(process.execPath, [CLI, "gemini-state", "prune"], { cwd: sb.root, env: sb.env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /removid/);
  });
});

describe("executores simultâneos acima do recomendado", () => {
  it("doctor avisa quando maxConcurrentExecutors passa de 4 ou é null", () => {
    for (const value of [8, null]) {
      sb = makeSandbox({ limits: { maxConcurrentExecutors: value } });
      const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { cwd: sb.root, env: sb.env, encoding: "utf8" });
      const report = JSON.parse(r.stdout) as { warnings: string[] };
      assert.ok(report.warnings.some((w) => /maxConcurrentExecutors/.test(w) && /recomendado/.test(w)), JSON.stringify(report.warnings));
      sb.cleanup(); sb = undefined;
    }
    sb = makeSandbox();
    const ok = JSON.parse(spawnSync(process.execPath, [CLI, "doctor", "--json"], { cwd: sb.root, env: sb.env, encoding: "utf8" }).stdout) as { warnings: string[] };
    assert.ok(!ok.warnings.some((w) => /maxConcurrentExecutors/.test(w)));
  });
});

describe("gemini no Windows (plataforma injetada)", () => {
  const WIN = [{ version: "1.5.3", platform: "win32" as const }];
  const winEnv = (s: Sandbox, extra: Record<string, string> = {}) => ({ ...s.env, PATH: withFakeAgyPath(`${join(process.execPath, "..")}${delimiter}${s.env.PATH ?? ""}`), LOCALAPPDATA: join(s.home, "AppData", "Local"), ...extra });
  const offline = async () => { throw new Error("offline"); };

  it("live availability on win32 never calls probeSandbox and offers gemini", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    let probed = 0;
    const avail = await liveAvailability(new Store(sb.root), loadConfig(sb.root), winEnv(sb), sb.authPaths, false,
      { platform: "win32", verified: WIN, probeSandbox: () => { probed++; return { ok: false, reason: "não deveria rodar" }; } });
    const g = avail("gemini");
    assert.equal(probed, 0);
    assert.equal(g.available, true, JSON.stringify(g));
  });

  it("live availability on win32 reports a refused probe profile, not an unverified version", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const env = winEnv(sb);
    mkdirSync(env.LOCALAPPDATA, { recursive: true });
    writeFileSync(join(env.LOCALAPPDATA, ".codeium.yml"), "");
    const g = (await liveAvailability(new Store(sb.root), loadConfig(sb.root), env, sb.authPaths, false, { platform: "win32", verified: WIN }))("gemini");
    assert.equal(g.available, false);
    assert.ok(g.reasons.some((r) => /^sonda do agy: .*config do agy acima/.test(r)), JSON.stringify(g.reasons));
    assert.ok(!g.reasons.some((r) => /não verificado/.test(r)), JSON.stringify(g.reasons));
  });

  it("a codeium.yaml in the project root keeps gemini out of routing and is a doctor blocker", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    writeFileSync(join(sb.root, "codeium.yaml"), "");
    const g = (await liveAvailability(new Store(sb.root), loadConfig(sb.root), winEnv(sb), sb.authPaths, false, { platform: "win32", verified: WIN }))("gemini");
    assert.equal(g.available, false);
    assert.ok(g.reasons.some((r) => /config do agy acima da worktree \(codeium\.yaml/.test(r)), JSON.stringify(g.reasons));
    const d = await doctor(sb.root, winEnv(sb), sb.authPaths, offline, { platform: "win32" as const, verified: WIN });
    const blockers = ((d.providers as Record<string, unknown>).gemini as { blockers: string[] }).blockers;
    assert.ok(blockers.some((b) => /codeium\.yaml/.test(b)), JSON.stringify(blockers));
  });

  it("doctor on win32: sandbox-exec does not apply, and a missing login signal blocks", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    let probed = 0;
    const opts = { platform: "win32" as const, verified: WIN, probeSandbox: () => { probed++; return { ok: false, reason: "não deveria rodar" }; } };
    const ok = await doctor(sb.root, winEnv(sb), sb.authPaths, offline, opts);
    const g = (ok.providers as Record<string, unknown>).gemini as { blockers: string[]; sandbox: unknown };
    assert.deepEqual(g.blockers, [], JSON.stringify(g));
    assert.equal(g.sandbox, null);
    assert.equal(probed, 0);
    assert.equal(ok.ready.gemini, true);
    assert.match(formatDoctor(ok), /sandbox-exec: não se aplica \(Windows: uma trava, decisão do dono\)/);
    const none = await doctor(sb.root, winEnv(sb, { FAKE_AGY_AUTH: "none" }), sb.authPaths, offline, opts);
    assert.equal(none.ready.gemini, false);
    assert.ok(((none.providers as Record<string, unknown>).gemini as { blockers: string[] }).blockers.some((b) => /login do agy/.test(b)));
  });
});

describe("disponibilidade e cota do gemini", () => {
  it("live availability returns a gemini entry (unverified → unavailable) without breaking the others", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    const avail = await liveAvailability(new Store(sb.root), loadConfig(sb.root), sb.env, sb.authPaths);
    const g = avail("gemini");
    assert.equal(g.available, false);
    assert.ok(g.reasons.length > 0);
    assert.equal(typeof avail("codex").available, "boolean");
  });
  it("an odd agy --version output shows up bounded and on one line", { skip: process.platform !== "darwin" }, async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    const avail = await liveAvailability(new Store(sb.root), loadConfig(sb.root), { ...sb.env, PATH: `${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}`, FAKE_AGY_VERSION: `1.5.14\n${"x".repeat(5000)}` }, sb.authPaths);
    const reason = avail("gemini").reasons.find((r) => r.includes("agy")) ?? "";
    assert.ok(reason.length > 0 && reason.length < 200, reason.slice(0, 300));
    assert.ok(!reason.includes("\n"));
  });
  it("live availability checks the agy login (and sandbox-exec) before offering gemini", { skip: process.platform !== "darwin" }, async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const env = { ...sb.env, PATH: `${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}`, FAKE_AGY_VERSION: "1.5.14" };
    const ok = await liveAvailability(new Store(sb.root), loadConfig(sb.root), env, sb.authPaths);
    assert.equal(ok("gemini").available, true, JSON.stringify(ok("gemini")));
    const bad = await liveAvailability(new Store(sb.root), loadConfig(sb.root), { ...env, FAKE_AGY_AUTH: "apikey" }, sb.authPaths);
    assert.equal(bad("gemini").available, false);
    assert.ok(bad("gemini").reasons.some((r) => /login/.test(r)), JSON.stringify(bad("gemini")));
  });
  it("a failing probe setup (no usable TMPDIR) only makes gemini unavailable", { skip: process.platform !== "darwin" }, async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const env = { ...sb.env, PATH: `${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}`, FAKE_AGY_VERSION: "1.5.14" };
    const baseline = await liveAvailability(new Store(sb.root), loadConfig(sb.root), env, sb.authPaths);
    const blocker = join(sb.root, "not-a-dir");
    writeFileSync(blocker, "x");
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = blocker;
    try {
      const avail = await liveAvailability(new Store(sb.root), loadConfig(sb.root), env, sb.authPaths);
      assert.equal(avail("gemini").available, false);
      assert.ok(avail("gemini").reasons.some((r) => /tempor|sonda|login/.test(r)), JSON.stringify(avail("gemini")));
      for (const p of ["claude", "codex"] as const) assert.deepEqual(avail(p), baseline(p), p);
    } finally { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; }
  });
  it("version labels never carry unexpected --version text", async () => {
    const { agyVersionLabel } = await import("../src/adapters/gemini.js");
    assert.equal(agyVersionLabel("1.5.14+build.7"), "1.5.14+build.7");
    assert.match(agyVersionLabel("signed in as pessoa@exemplo.com"), /^sha256:[0-9a-f]{16}$/);
    assert.equal(agyVersionLabel(null), "desconhecida");
    assert.match(agyVersionLabel(`1.5.14+${"a".repeat(8192)}`), /^sha256:[0-9a-f]{16}$/);
  });
  it("inside the Codex sandbox, inconclusive checks are deferred but a disallowed login still blocks", { skip: process.platform !== "darwin" }, async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const env = { ...sb.env, PATH: `${join(process.execPath, "..")}${delimiter}${sb.env.PATH ?? ""}`, FAKE_AGY_VERSION: "1.5.14", CODEX_SANDBOX: "seatbelt" };
    const check = async (extra: Record<string, string>) => (await liveAvailability(new Store(sb!.root), loadConfig(sb!.root), { ...env, ...extra }, sb!.authPaths))("gemini");
    const ok = await check({});
    assert.equal(ok.available, true, JSON.stringify(ok));
    assert.ok(ok.reasons.some((r) => /não verificáve/.test(r)));
    const unreadable = await check({ FAKE_AGY_NO_MODELS: "1" });
    assert.equal(unreadable.available, true, JSON.stringify(unreadable));
    const apikey = await check({ FAKE_AGY_AUTH: "apikey" });
    assert.equal(apikey.available, false, JSON.stringify(apikey));
    const conflict = await check({ FAKE_AGY_AUTH: "conflict" });
    assert.equal(conflict.available, false, JSON.stringify(conflict));
    const failedApikey = await check({ FAKE_AGY_AUTH: "apikey", FAKE_AGY_NO_MODELS: "1" });
    assert.equal(failedApikey.available, false, JSON.stringify(failedApikey));
  });
  it("a saved gemini exhaustion shows up in quotaStates", () => {
    sb = makeSandbox();
    const store = new Store(sb.root);
    saveQuota(store, "gemini", { status: "exhausted", usedPercent: 100, resetsAt: new Date(Date.now() + 3600_000).toISOString(), observedAt: new Date().toISOString(), source: "task-error", affectedModels: null });
    assert.equal(quotaStates(store).gemini?.status, "exhausted");
  });
});

describe("capacidade do gemini", () => {
  it("a gemini capacity cooldown blocks and survives the next write", async () => {
    const { recordCapacity, capacityBlock } = await import("../src/orchestration/capacity.js");
    sb = makeSandbox();
    const store = new Store(sb.root);
    recordCapacity(store, "gemini", "gemini-4-argon-high");
    recordCapacity(store, "codex", "gpt-6.1-sol");
    assert.match(String(capacityBlock(store, "gemini", "gemini-4-argon-high")), /sem capacidade/);
  });
});

describe("diagnóstico de scope.deny não aplicável", () => {
  it("liveAvailability names the deny glob that blocks gemini", async () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } }, scope: { deny: [".git/**", "?.txt"] } });
    const avail = await liveAvailability(new Store(sb.root), loadConfig(sb.root), sb.env, sb.authPaths);
    assert.ok(avail("gemini").reasons.some((r) => /scope\.deny/.test(r)), JSON.stringify(avail("gemini")));
  });
});

describe("recomendação com scope.deny não aplicável", () => {
  it("recommend notes say which deny glob keeps gemini out", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true } }, scope: { deny: [".git/**", "?.txt"] } });
    const r = recommend(new Store(sb.root), loadConfig(sb.root), { kind: "implement", tags: [], risk: "medium", brain: null }, allUp, withGemini);
    assert.ok(JSON.stringify(r).includes("scope.deny"), JSON.stringify(r).slice(0, 400));
  });

  it("doctor shows gemini image generation readiness", async () => {
    const WIN = [{ version: "1.5.3", platform: "win32" as const }];
    const winEnv = (s: Sandbox) => ({ ...s.env, PATH: withFakeAgyPath(`${join(process.execPath, "..")}${delimiter}${s.env.PATH ?? ""}`), LOCALAPPDATA: join(s.home, "AppData", "Local") });
    const offline = async () => { throw new Error("offline"); };
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const base = { platform: "win32" as const, verified: WIN };
    const off = await doctor(sb.root, winEnv(sb), sb.authPaths, offline, base);
    assert.match(formatDoctor(off), /geração de imagem: bloqueada \(agy 1\.5\.3 sem verificação de imagem\)/);
    const on = await doctor(sb.root, winEnv(sb), sb.authPaths, offline, { ...base, imageVerified: WIN });
    assert.match(formatDoctor(on), /geração de imagem: pronta/);
    const store = new Store(sb.root);
    mkdirSync(store.base, { recursive: true });
    saveGeminiImageQuota(store, "2099-01-01T00:00:00Z");
    const out = await doctor(sb.root, winEnv(sb), sb.authPaths, offline, { ...base, imageVerified: WIN });
    assert.match(formatDoctor(out), /geração de imagem: bloqueada \(cota semanal do Gemini esgotada até 2099-01-01T00:00:00Z\)/);
  });
});

describe("roteador: imagem com gemini", () => {
  const img = { kind: "asset" as const, tags: [], risk: "medium" as const, brain: null, needs: ["image_generation" as const] };
  const gemImage: Catalog = { ...withGemini, providers: { ...withGemini.providers, gemini: { ...withGemini.providers.gemini, tools: ["image_generation"], models: withGemini.providers.gemini.models.map((m) => ({ ...m, capabilities: ["code", "image_generation"] })) } } };
  it("router does not grant image_generation to gemini without catalog info", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } }, routing: { candidates: [{ executor: "codex", model: "gpt-6-astra" }, { executor: "gemini", model: "gemini-4-argon-high" }] } });
    const r = recommend(new Store(sb.root), loadConfig(sb.root), img, allUp, null);
    assert.ok(r.candidates.some((c) => c.executor === "codex"), JSON.stringify(r.candidates.map((c) => c.executor)));
    assert.notEqual(r.decision.executor, "gemini");
    assert.ok(r.notes.some((n) => /gemini[^,]*\(sem image_generation\)/.test(n)), JSON.stringify(r.notes));
  });
  it("unknown image target keeps the only available executor eligible", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    const r = recommend(new Store(sb.root), loadConfig(sb.root), { ...img, paths: [] },
      (p) => ({ available: p === "gemini", reasons: [] }), gemImage);
    assert.equal(r.decision.executor, "gemini", JSON.stringify(r.notes));
  });

  it("recommend preserves a comma in a requested image path", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: fakeAgyCommand() } }, billing: { acknowledgeUnverifiableExtraUsage: { gemini: true } } });
    const rel = "assets/banner,large.jpg";
    const request = sb.request(baseRequest("claude", { kind: "asset", needs: img.needs, scope: { allowedPaths: [rel] } }));
    const env = { ...sb.env, FAKE_AGY_VERSION: "1.5.30", PATH: withFakeAgyPath(sb.env.PATH ?? ""), LOCALAPPDATA: join(sb.home, "AppData", "Local") };
    const cli = spawnSync(process.execPath, [CLI, "recommend", "--request", request, "--json"], { cwd: sb.root, env, encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    const r = JSON.parse(cli.stdout) as ReturnType<typeof recommend>;
    assert.deepEqual(r.query.paths?.map((p) => p.rel), [rel]);
    assert.ok(r.candidates.some((c) => c.executor === "gemini"), JSON.stringify(r.notes));
  });

  it("router drops gemini for an image task whose known target gemini would refuse", () => {
    const box = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    sb = box;
    const store = new Store(box.root);
    mkdirSync(store.base, { recursive: true });
    const at = (...rels: string[]) => recommend(store, loadConfig(box.root), { ...img, paths: rels.map((rel) => ({ rel, isDir: false })) }, allUp, gemImage);
    assert.ok(at("assets/a.jpg").candidates.some((c) => c.executor === "gemini"));
    for (const r of [at("assets/a.webp"), at("assets/a.jpg", "assets/b.jpg")]) {
      assert.ok(!r.candidates.some((c) => c.executor === "gemini"), JSON.stringify(r.candidates.map((c) => c.executor)));
      assert.ok(r.notes.some((n) => n.includes("gemini (imagem pede um único alvo .png ou .jpg)")), JSON.stringify(r.notes));
    }
  });

  it("router drops gemini for images while image quota is out", () => {
    sb = makeSandbox({ executors: { gemini: { enabled: true, command: [FAKE_AGY] } } });
    const store = new Store(sb.root);
    mkdirSync(store.base, { recursive: true });
    const before = recommend(store, loadConfig(sb.root), img, allUp, gemImage);
    assert.ok(before.candidates.some((c) => c.executor === "gemini"), JSON.stringify(before.candidates.map((c) => c.executor)));
    saveGeminiImageQuota(store, "2099-01-01T00:00:00Z");
    const r = recommend(store, loadConfig(sb.root), img, allUp, gemImage);
    assert.ok(!r.candidates.some((c) => c.executor === "gemini"));
    assert.ok(r.notes.some((n) => n.includes("gemini (cota semanal do Gemini esgotada até 2099-01-01T00:00:00Z)")), JSON.stringify(r.notes));
    const plain = recommend(store, loadConfig(sb.root), { kind: "implement", tags: [], risk: "medium", brain: null }, allUp, gemImage);
    assert.ok(plain.candidates.some((c) => c.executor === "gemini"));
  });
});
