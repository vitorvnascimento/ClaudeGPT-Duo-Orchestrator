#!/usr/bin/env node
// agy (Antigravity CLI) simulado: `--version`, `--help`, `models` e o modo headless stream-json.
// O headless reproduz uma gravação real de tests/fixtures/agy/ (FAKE_AGY_SCENARIO) ou um relatório válido.
import { symlinkSync, chmodSync, appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { log, readStdin, report as fakeReport } from "./fake-common.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const valueOf = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);
// Testes do perfil privado: registra onde e com que perfil cada chamada rodou.
if (process.env.FAKE_AGY_ENV_OUT) {
  const e = process.env;
  const dirs = Object.fromEntries(["APPDATA", "LOCALAPPDATA", "TEMP"].map((k) => [`${k}_exists`, Boolean(e[k] && existsSync(e[k]))]));
  appendFileSync(e.FAKE_AGY_ENV_OUT, `${JSON.stringify({ argv: args.slice(0, 1), cwd: process.cwd(), HOME: e.HOME, USERPROFILE: e.USERPROFILE ?? null, APPDATA: e.APPDATA ?? null, LOCALAPPDATA: e.LOCALAPPDATA ?? null, TEMP: e.TEMP ?? null, TMP: e.TMP ?? null, AGY_CLI_DISABLE_AUTO_UPDATE: e.AGY_CLI_DISABLE_AUTO_UPDATE ?? null, ...dirs })}\n`);
}

if (has("--version")) { process.stdout.write(`${process.env.FAKE_AGY_VERSION ?? "1.5.3"}\n`); process.exit(Number(process.env.FAKE_AGY_VERSION_EXIT ?? 0)); }
if (has("--help")) { process.stdout.write(readFileSync(join(here, "agy", "help-1.5.3.txt"), "utf8")); process.exit(0); }
if (args[0] === "usage") {
  log({ cmd: "agy-usage", home: process.env.HOME });
  const exit = Number(process.env.FAKE_AGY_USAGE_EXIT ?? 0);
  const out = process.env.FAKE_AGY_USAGE ?? "Gemini Models\tWeekly Limit Remaining\t37%\t2026-12-12T22:27:40Z\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\n";
  (exit ? process.stderr : process.stdout).write(out);
  process.exit(exit);
}
if (args[0] === "models") {
  log({ cmd: "agy-models", home: process.env.HOME });
  // Testes de corrida: cria um arquivo durante a checagem de login da delegação (a que roda na pasta da tentativa).
  if (process.env.FAKE_AGY_MODELS_TOUCH && /attempt-/.test(process.cwd())) writeFileSync(process.env.FAKE_AGY_MODELS_TOUCH, "");
  // Troca do executável no meio da delegação: o link do lançador passa a apontar para outro arquivo.
  // Allowlist do gate removida durante o login (attempt fica em <home>/tmp/attempt-*).
  if (process.env.FAKE_AGY_MODELS_RM_ALLOWLIST && /attempt-/.test(process.cwd())) rmSync(join(dirname(dirname(process.cwd())), "duo-gate", "allowlist.json"));
  if (process.env.FAKE_AGY_MODELS_SWAP && /attempt-/.test(process.cwd())) { const [link, target] = JSON.parse(process.env.FAKE_AGY_MODELS_SWAP); rmSync(link); symlinkSync(target, link); }
  if (process.env.HOME) {
    const d = join(process.env.HOME, ".gemini", "antigravity-cli", "log");
    mkdirSync(d, { recursive: true });
    if (process.env.FAKE_AGY_LOG_SUBDIR) mkdirSync(join(d, "subdir"), { recursive: true });
    if (process.env.FAKE_AGY_LOG_NESTED) { mkdirSync(join(d, "sub"), { recursive: true }); writeFileSync(join(d, "sub", "nested.log"), "authenticated via apikey (effective: apikey)\nauthMethod=api_key\n"); }
    if (process.env.FAKE_AGY_LOG_LINK) { writeFileSync(join(d, "..", "outside.log"), "authenticated via apikey (effective: apikey)\n"); symlinkSync(join(d, "..", "outside.log"), join(d, "link.log")); }
    if (process.env.FAKE_AGY_LOG_UNREADABLE) { writeFileSync(join(d, "locked.log"), "authenticated via apikey (effective: apikey)\n"); chmodSync(join(d, "locked.log"), 0); }
    writeFileSync(join(d, "cli-fake.log"), process.env.FAKE_AGY_AUTH === "none"
      ? "I1 main.go:1] sem sinal de login\n"
      : process.env.FAKE_AGY_AUTH === "partial-apikey"
      ? "I1 auth.go:157] ChainedAuth: authenticated via apikey (effective: apikey)\n"
      : process.env.FAKE_AGY_AUTH === "conflict"
      ? "I1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)\nI1 server_oauth.go:221] applyAuthResult: email=x@y.z, authMethod=consumer, quotaProject=\nI1 auth.go:157] ChainedAuth: authenticated via apikey (effective: apikey)\nI1 server_oauth.go:221] applyAuthResult: authMethod=api_key, quotaProject=\n"
      : process.env.FAKE_AGY_AUTH === "apikey"
      ? "I1 auth.go:157] ChainedAuth: authenticated via apikey (effective: apikey)\nI1 server_oauth.go:221] applyAuthResult: email=x@y.z, authMethod=api_key, quotaProject=\n"
      : "I1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)\nI1 server_oauth.go:221] applyAuthResult: email=x@y.z, authMethod=consumer, quotaProject=\n");
  }
  if (process.env.FAKE_AGY_NO_MODELS) { process.stderr.write("Error: Please sign in to view available models.\n"); process.exit(1); }
  process.stdout.write("Fetching available models...\ngemini-4-argon-high\tGemini 4 Argon (High)\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n");
  process.exit(0);
}
const stdin = await readStdin();
log({ cmd: "agy-run", args, stdin, home: process.env.HOME, tmpdir: process.env.TMPDIR, cwd: process.cwd() });
// Simula escritas do executor no cwd (worktree), como o write_file real faria.
const writes = JSON.parse(process.env.FAKE_AGY_WRITES ?? "{}");
// null apaga o arquivo (exclusão no patch)
for (const [rel, content] of Object.entries(writes)) { if (content === null) { rmSync(join(process.cwd(), rel), { force: true }); continue; } mkdirSync(dirname(join(process.cwd(), rel)), { recursive: true }); writeFileSync(join(process.cwd(), rel), content.startsWith("base64:") ? Buffer.from(content.slice(7), "base64") : content); }
// Conferência pós-tarefa (Windows): escrita fora da worktree e um comando de outro escritor durante a tentativa.
for (const [abs, content] of Object.entries(JSON.parse(process.env.FAKE_AGY_ABS_WRITES ?? "{}"))) writeFileSync(abs, content);
if (process.env.FAKE_AGY_EXEC) {
  const r = spawnSync(process.execPath, JSON.parse(process.env.FAKE_AGY_EXEC), { cwd: process.env.FAKE_AGY_EXEC_CWD, encoding: "utf8", env: { ...process.env, ...JSON.parse(process.env.FAKE_AGY_EXEC_ENV ?? "{}") } });
  if (process.env.FAKE_AGY_EXEC_OUT) writeFileSync(process.env.FAKE_AGY_EXEC_OUT, `${r.status}\n${r.stdout}\n${r.stderr}`);
}
const scenario = process.env.FAKE_AGY_SCENARIO;
if (scenario) { process.stdout.write(readFileSync(join(here, "agy", `${scenario}.ndjson`), "utf8")); process.exit(0); }
const model = valueOf("--model") ?? "gemini-x";
const conv = valueOf("--conversation") ?? "00000000-0000-4000-8000-000000000001";
// Simula o hook: registra o modelo em uso no log do gate, como o gate real faria.
// O log é o desta tentativa: o caminho vem do comando do hook em .agents/hooks.json da worktree.
// macOS: DUO_GATE_LOG='<log>'; Windows: node "<script>" "<allowlist>" "<log>" "<timeout>".
let gateLog = null;
try {
  const cmd = JSON.parse(readFileSync(join(process.cwd(), ".agents", "hooks.json"), "utf8"))["duo-gate"].PreToolUse[0].hooks[0].command;
  gateLog = /DUO_GATE_LOG='([^']+)'/.exec(cmd)?.[1] ?? / node "[^"]*" "[^"]*" "([^"]*)" "\d+"/.exec(cmd)?.[1] ?? null;
} catch { gateLog = null; }
if (gateLog && existsSync(dirname(gateLog))) appendFileSync(gateLog, `${JSON.stringify({ tool: "write_file", decision: "allow", modelName: process.env.FAKE_AGY_SERVED_MODEL ?? model })}\n`);
// Allowlist da tentativa (mesma pasta do log do gate): os testes conferem a marca de tarefa de imagem.
if (gateLog) { try { log({ cmd: "agy-allowlist", images: JSON.parse(readFileSync(join(dirname(gateLog), "allowlist.json"), "utf8")).images ?? null }); } catch { /* sem allowlist */ } }
// Imagem do subagente image-generator: o agy real grava o PNG em <HOME>/.gemini/antigravity-cli/brain/<conversa>/.
// png → 1 imagem; two → 2 (a segunda mais nova); jpeg → um JPEG; none → só as chamadas, sem arquivo.
const imageMode = process.env.FAKE_AGY_IMAGE;
if (imageMode) {
  const brain = join(process.env.HOME, ".gemini", "antigravity-cli", "brain", conv);
  mkdirSync(brain, { recursive: true });
  const png = (tag) => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0); ihdr.write("IHDR", 4, "latin1"); ihdr.writeUInt32BE(16, 8); ihdr.writeUInt32BE(16, 12);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from(tag)]);
  };
  const n = imageMode === "two" ? 2 : imageMode === "none" ? 0 : 1;
  for (let i = 1; i <= n; i++) {
    const file = join(brain, `img_${i}.png`);
    writeFileSync(file, imageMode === "jpeg" ? Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]) : png(`img-${i}`));
    const t = new Date(Date.now() + i * 1000);
    utimesSync(file, t, t);
  }
  if (gateLog && existsSync(dirname(gateLog))) {
    appendFileSync(gateLog, `${JSON.stringify({ tool: "invoke_subagent", decision: "allow", modelName: process.env.FAKE_AGY_SERVED_MODEL ?? model, sub: false })}\n`);
    // Uma liberação por imagem gerada; FAKE_AGY_IMAGE_ALLOWS simula geração que passou sem o gate (hook falhou aberto).
    const allows = Number(process.env.FAKE_AGY_IMAGE_ALLOWS ?? Math.max(n, 1));
    for (let i = 0; i < allows; i++) appendFileSync(gateLog, `${JSON.stringify({ tool: "generate_image", decision: "allow", modelName: "gemini-4-hydrogen-tiered-high", sub: true })}\n`);
  }
}
const report = { ...fakeReport(Object.keys(writes)), testsRun: [], ...JSON.parse(process.env.FAKE_REPORT ?? "{}") };
const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
emit({ event: "init", conversation_id: conv, init: { model, cwd: process.cwd(), tools: ["write_file"], permission_mode: "request-review" } });
// Passos de ferramenta do fluxo principal ([[índice, ferramenta, estado, decisão?], ...]), como o agy real emite. Com
// decisão, o hook simulado grava a linha do gate (passo e conversa) antes do evento, como o gate real.
for (const [i, tool, state, decision] of JSON.parse(process.env.FAKE_AGY_STEPS ?? "[]")) {
  if (decision && gateLog) appendFileSync(gateLog, `${JSON.stringify({ tool, decision, modelName: model, sub: false, stepIdx: i, conversationId: conv })}\n`);
  emit({ event: "step_update", step_update: { conversation_id: conv, step_index: i, step_type: "tool", tool_name: tool, state } });
}
emit({ event: "result", result: { conversation_id: conv, status: "SUCCESS", response: JSON.stringify(report), duration_seconds: 0.5, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
