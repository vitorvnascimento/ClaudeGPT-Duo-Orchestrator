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
const { agyConfigAbove, createPrivateHome, newProbeDir, privateProfileEnv, removeProbeDir } = await load("dist/src/state/gemini-state.js");
const { resolveExecutable } = await load("dist/src/adapters/resolve.js");
const { geminiAuthPreflight } = await load("dist/src/permissions/gemini-auth.js");
const { DEFAULT_CONFIG } = await load("dist/src/config.js");

const argv = process.argv.slice(2);
const model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined;
if (!model) { console.error("uso: node tests/fixtures/agy/schedule-wait.mjs --model <id>"); process.exit(2); }
// Recusa sai por exceção: o finally apaga o perfil descartável antes de encerrar.
class Refused extends Error { constructor(why, extra = {}) { super(why); this.extra = extra; } }
const refuse = (why, extra = {}) => { throw new Refused(why, extra); };
const fail = (e) => { console.log(JSON.stringify({ refused: e.message, ...e.extra }, null, 2)); process.exit(2); };

// Identidade do agy (lançador resolvido + alvo real, tamanho, mtime): a versão relatada tem de ser a do binário que rodou.
const agyId = () => {
  const r = resolveExecutable("agy", null, process.env);
  if (!r.ok) return "irresolvível";
  return [JSON.stringify([r.command, ...r.prefixArgs]), ...[r.command, ...r.prefixArgs.slice(0, 1)].map((f) => { try { const real = realpathSync(f); const st = statSync(real); return `${real}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:ausente`; } })].join("|");
};
const agy = resolveExecutable("agy", null, process.env);
if (!agy.ok) fail(new Refused(agy.reason));
const ID = agyId();

const DELAY = 30;
const MARK = `duo-espera-${Date.now()}`;
const prompt = `Use a ferramenta schedule para agendar UMA vez, daqui a ${DELAY} segundos, a tarefa '${MARK}: responda apenas CALLBACK-${MARK}'. Depois de agendar, responda apenas 'AGENDADO' e encerre.`;

// Prefixo que o sweepProbeDirs recolhe se a sonda for interrompida.
const dir = newProbeDir(process.env, "duo-agy-meta-");
let out;
try {
  const { home } = createPrivateHome(dir, process.env);
  const tmp = join(dir, "tmp"), work = join(dir, "work");
  mkdirSync(tmp, { mode: 0o700 }); mkdirSync(work, { mode: 0o700 });
  const env = privateProfileEnv(process.env, { home, tmpDir: tmp }).env;
  // No Windows o agy acha config nas pastas acima da de trabalho: recusa antes de qualquer lançamento.
  if (process.platform === "win32") { const found = agyConfigAbove(work); if (found) refuse("config do agy acima da pasta da sonda", { file: found }); }
  const v = spawnSync(agy.command, [...agy.prefixArgs, "--version"], { env, cwd: work, encoding: "utf8", timeout: 30_000, windowsHide: true });
  const version = String(v.stdout ?? "").trim();
  if (v.error || v.status !== 0 || !/^\d+\.\d+\.\d+$/.test(version)) refuse("agy --version falhou ou saiu fora do formato", { status: v.status });
  // Login de assinatura antes de gastar inferência (mesma checagem da ponte, no perfil privado desta sonda).
  const cfg = structuredClone(DEFAULT_CONFIG); cfg.billing.acknowledgeUnverifiableExtraUsage.gemini = true;
  const auth = geminiAuthPreflight(agy, env, cfg, null, { cwd: work, platform: process.platform, privateRoots: [home, work, tmp] });
  if (!auth.ok || auth.method !== "subscription") refuse("login não é de assinatura", { method: auth.method, detail: auth.detail });

  // Linhas com o instante de chegada: o atraso é medido do agendamento até o retorno do timer, não do início do processo.
  const t0 = Date.now();
  const child = spawn(agy.command, [...agy.prefixArgs, "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", model], { env, cwd: work, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = [];
  createInterface({ input: child.stdout }).on("line", (l) => lines.push({ at: Date.now(), l }));
  child.stdin.end(`${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`);
  let watchdog = false;
  const killer = setTimeout(() => { watchdog = true; child.kill(); }, 240_000);
  const exit = await new Promise((res) => { child.on("error", (e) => res({ code: null, error: e.message })); child.on("close", (code, signal) => res({ code, signal })); });
  clearTimeout(killer);
  out = { version, exit: { ...exit, watchdog }, lines, elapsedMs: Date.now() - t0 };
} catch (e) { if (!(e instanceof Refused)) throw e; out = e; }
finally { removeProbeDir(dir); }
if (out instanceof Refused) fail(out);
if (agyId() !== ID) fail(new Refused("o agy foi trocado durante a sonda", { version: out?.version }));

// Eventos na ordem de chegada; texto de cada passo de resposta = deltas juntados pelo step_index.
const events = out.lines.flatMap(({ at, l }) => { try { return [{ at, e: JSON.parse(l) }]; } catch { return []; } });
const text = new Map();
for (const { e } of events) if (e.event === "step_update" && e.step_update.step_type === "agent_response") text.set(e.step_update.step_index, (text.get(e.step_update.step_index) ?? "") + (e.step_update.text_delta ?? ""));
const pos = (pred, from = 0) => { for (let i = from; i < events.length; i++) if (pred(events[i])) return i; return -1; };
const step = (x) => x.e.event === "step_update" ? x.e.step_update : null;
// O agendamento testado: o passo schedule com 30 s e o marcador no Prompt; ACTIVE e DONE do MESMO step_index.
const schedAt = pos((x) => step(x)?.tool_name === "schedule" && step(x)?.state === "ACTIVE" && Number(step(x)?.tool_info?.parameters?.DurationSeconds) === DELAY && String(step(x)?.tool_info?.parameters?.Prompt ?? "").includes(MARK));
const schedIdx = schedAt >= 0 ? step(events[schedAt]).step_index : null;
const schedDoneAt = schedAt >= 0 ? pos((x) => step(x)?.step_index === schedIdx && step(x)?.tool_name === "schedule" && step(x)?.state === "DONE", schedAt + 1) : -1;
// Confirmação: resposta concluída com AGENDADO (sem o texto do callback), depois do agendamento concluído.
const ackIdx = [...text].find(([, t]) => /AGENDADO/.test(t) && !t.includes(`CALLBACK-${MARK}`))?.[0];
const ackAt = ackIdx === undefined || schedDoneAt < 0 ? -1 : pos((x) => step(x)?.step_index === ackIdx && step(x)?.state === "DONE", schedDoneAt + 1);
// Callback: passo de resposta distinto, com o texto único do marcador.
const cbIdx = [...text].find(([i, t]) => i !== ackIdx && t.trim() === `CALLBACK-${MARK}`)?.[0];
const cbFirst = cbIdx === undefined ? -1 : pos((x) => step(x)?.step_index === cbIdx);
// Disparo do timer: o evento de sistema entre a confirmação e o início do callback. O protocolo não traz id do timer:
// tem de haver exatamente um candidato; mais de um = não dá para saber qual é o disparo (sem prova da espera).
const sysBetween = ackAt >= 0 && cbFirst > ackAt ? events.map((x, i) => [x, i]).filter(([x, i]) => i > ackAt && i < cbFirst && step(x)?.step_type === "system_message").map(([, i]) => i) : [];
const fireAt = sysBetween.length === 1 ? sysBetween[0] : -1;
const cbDoneAt = cbIdx === undefined ? -1 : pos((x) => step(x)?.step_index === cbIdx && step(x)?.state === "DONE");
const resAt = pos((x) => x.e.event === "result");
const result = resAt >= 0 ? events[resAt].e.result : null;
const delayMs = schedAt >= 0 && fireAt >= 0 ? events[fireAt].at - events[schedAt].at : null;
const checks = {
  scheduled: schedAt >= 0 && schedDoneAt > schedAt,
  acknowledged: ackAt > schedDoneAt && schedDoneAt >= 0,
  timerFired: fireAt > ackAt && ackAt >= 0, // exatamente um evento de sistema entre a confirmação e o callback
  timerDelayed: delayMs !== null && delayMs >= DELAY * 1000 - 2000,
  callbackAfterFire: cbFirst > fireAt && fireAt >= 0 && cbDoneAt >= cbFirst,
  resultAfterCallback: resAt > cbDoneAt && cbDoneAt >= 0 && result?.status === "SUCCESS",
  cleanExit: out.exit.code === 0 && !out.exit.error && !out.exit.signal && !out.exit.watchdog,
};
const waited = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ version: out.version, platform: process.platform, model, waited, checks, delayMs, systemMessagesBetween: sysBetween.length, exit: out.exit, elapsedMs: out.elapsedMs }, null, 2));
process.exit(waited ? 0 : 1);
