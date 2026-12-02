// Verifica, num perfil descartável e fora do duo (sem hook), se o `agy -p` espera um timer pendente da ferramenta
// schedule antes de sair. É a propriedade em que a checagem de efeito do P-schedule se apoia (SCHEDULE_WAIT_VERIFIED).
// Uso (na raiz do duo-orchestrator, depois do build): node tests/fixtures/agy/schedule-wait.mjs --model <id>
// Gasta 2-3 chamadas curtas do modelo, só depois de confirmar o login de assinatura. Saída: JSON; código 0 = esperou,
// 1 = não provou a espera, 2 = recusado antes de rodar (login, versão, agy trocado).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const { createPrivateHome, newProbeDir, privateProfileEnv, removeProbeDir } = await load("dist/src/state/gemini-state.js");
const { resolveExecutable } = await load("dist/src/adapters/resolve.js");
const { geminiAuthPreflight } = await load("dist/src/permissions/gemini-auth.js");
const { DEFAULT_CONFIG } = await load("dist/src/config.js");

const argv = process.argv.slice(2);
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
if (!model) { console.error("uso: node tests/fixtures/agy/schedule-wait.mjs --model <id>"); process.exit(2); }
const refuse = (why, extra = {}) => { console.log(JSON.stringify({ refused: why, ...extra }, null, 2)); process.exit(2); };

// Identidade do agy (lançador resolvido + alvo real, tamanho, mtime): a versão relatada tem de ser a do binário que rodou.
const agyId = () => {
  const r = resolveExecutable("agy", null, process.env);
  if (!r.ok) return "irresolvível";
  return [JSON.stringify([r.command, ...r.prefixArgs]), ...[r.command, ...r.prefixArgs.slice(0, 1)].map((f) => { try { const real = realpathSync(f); const st = statSync(real); return `${real}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:ausente`; } })].join("|");
};
const agy = resolveExecutable("agy", null, process.env);
if (!agy.ok) refuse(agy.reason);
const ID = agyId();

const DELAY = 30;
const MARK = `duo-espera-${Date.now()}`;
const prompt = `Use a ferramenta schedule para agendar UMA vez, daqui a ${DELAY} segundos, a tarefa '${MARK}: responda apenas CALLBACK-${MARK}'. Depois de agendar, responda apenas 'AGENDADO' e encerre.`;

const dir = newProbeDir(process.env, "duo-agy-wait-");
let out;
try {
  const { home } = createPrivateHome(dir, process.env);
  const tmp = join(dir, "tmp"), work = join(dir, "work");
  mkdirSync(tmp, { mode: 0o700 }); mkdirSync(work, { mode: 0o700 });
  const env = privateProfileEnv(process.env, { home, tmpDir: tmp }).env;
  const v = spawnSync(agy.command, [...agy.prefixArgs, "--version"], { env, cwd: work, encoding: "utf8", timeout: 30_000, windowsHide: true });
  const version = String(v.stdout ?? "").trim();
  if (v.error || v.status !== 0 || !/^\d+\.\d+\.\d+$/.test(version)) refuse("agy --version falhou ou saiu fora do formato", { status: v.status });
  // Login de assinatura antes de gastar inferência (mesma checagem da ponte, no perfil privado desta sonda).
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.billing.acknowledgeUnverifiableExtraUsage.gemini = true;
  const auth = geminiAuthPreflight(agy, env, cfg, null, { cwd: work, platform: process.platform, privateRoots: [home, work, tmp] });
  if (!auth.ok || auth.method !== "subscription") refuse("login não é de assinatura", { method: auth.method, detail: auth.detail });

  // Linhas com o instante de chegada: o atraso é medido do agendamento até o retorno do timer, não do início do processo.
  const t0 = Date.now();
  const child = spawn(agy.command, [...agy.prefixArgs, "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", model], { env, cwd: work, windowsHide: true });
  const lines = [];
  createInterface({ input: child.stdout }).on("line", (l) => lines.push({ at: Date.now(), l }));
  child.stdin.end(`${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`);
  const killer = setTimeout(() => child.kill(), 240_000);
  const exit = await new Promise((res) => { child.on("error", (e) => res({ code: null, error: e.message })); child.on("close", (code, signal) => res({ code, signal })); });
  clearTimeout(killer);
  out = { version, exit, lines, elapsedMs: Date.now() - t0 };
} finally { removeProbeDir(dir); }
if (agyId() !== ID) refuse("o agy foi trocado durante a sonda", { version: out?.version });

// Eventos na ordem de chegada; texto de cada passo de resposta = deltas juntados pelo step_index.
const events = out.lines.flatMap(({ at, l }) => { try { return [{ at, e: JSON.parse(l) }]; } catch { return []; } });
const text = new Map();
for (const { e } of events) if (e.event === "step_update" && e.step_update.step_type === "agent_response") text.set(e.step_update.step_index, (text.get(e.step_update.step_index) ?? "") + (e.step_update.text_delta ?? ""));
const pos = (pred) => events.findIndex(pred);
const step = (x) => x.e.event === "step_update" ? x.e.step_update : null;
const schedAt = pos((x) => step(x)?.tool_name === "schedule" && step(x)?.state === "ACTIVE" && Number(step(x)?.tool_info?.parameters?.DurationSeconds) === DELAY);
const schedDone = schedAt >= 0 && pos((x) => step(x)?.tool_name === "schedule" && step(x)?.state === "DONE") > schedAt;
// Confirmação: resposta concluída com AGENDADO (e sem o texto do callback) depois do agendamento.
const ackIdx = [...text].find(([i, t]) => /AGENDADO/.test(t) && !t.includes(`CALLBACK-${MARK}`))?.[0];
const ackAt = ackIdx === undefined ? -1 : pos((x) => step(x)?.step_index === ackIdx && step(x)?.state === "DONE");
// Retorno do timer: passo de resposta distinto, com o texto único do callback, concluído depois da confirmação.
const cbIdx = [...text].find(([i, t]) => i !== ackIdx && t.trim() === `CALLBACK-${MARK}`)?.[0];
const cbAt = cbIdx === undefined ? -1 : pos((x) => step(x)?.step_index === cbIdx && step(x)?.state === "DONE");
const resAt = pos((x) => x.e.event === "result");
const result = resAt >= 0 ? events[resAt].e.result : null;
const delayMs = schedAt >= 0 && cbAt >= 0 ? events[cbAt].at - events[schedAt].at : null;
const checks = {
  scheduled: schedAt >= 0 && schedDone,
  acknowledged: ackAt > schedAt,
  callbackAfterAck: cbAt > ackAt && ackAt >= 0,
  callbackDelayed: delayMs !== null && delayMs >= DELAY * 1000 - 2000,
  resultAfterCallback: resAt > cbAt && cbAt >= 0 && result?.status === "SUCCESS",
  cleanExit: out.exit.code === 0 && !out.exit.error && !out.exit.signal,
};
const waited = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ version: out.version, platform: process.platform, model, waited, checks, delayMs, exit: out.exit, elapsedMs: out.elapsedMs }, null, 2));
process.exit(waited ? 0 : 1);
