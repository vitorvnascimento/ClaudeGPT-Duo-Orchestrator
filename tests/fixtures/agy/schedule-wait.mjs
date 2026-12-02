// Verifica, num perfil descartável e fora do duo (sem hook), se o `agy -p` espera um timer pendente da ferramenta
// schedule antes de sair. É a propriedade em que a checagem de efeito do P-schedule se apoia (SCHEDULE_WAIT_VERIFIED).
// Uso (na raiz do duo-orchestrator, depois do build): node tests/fixtures/agy/schedule-wait.mjs --model <id>
// Gasta 2-3 chamadas curtas do modelo. Saída: JSON com { version, platform, waited, ... }; código 0 = esperou.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const { withMetadataProfile } = await load("dist/src/state/gemini-state.js");
const { resolveExecutable } = await load("dist/src/adapters/resolve.js");
const argv = process.argv.slice(2);
const model = argv[argv.indexOf("--model") + 1];
if (!argv.includes("--model") || !model) { console.error("uso: node tests/fixtures/agy/schedule-wait.mjs --model <id>"); process.exit(2); }
const agy = resolveExecutable("agy", null, process.env);
if (!agy.ok) { console.error(agy.reason); process.exit(2); }
const DELAY = 30;
const prompt = `Use a ferramenta schedule para agendar UMA vez, daqui a ${DELAY} segundos, a tarefa 'duo-espera-teste: responda apenas FIM'. Depois de agendar, responda 'AGENDADO' e encerre.`;
const run = (args) => withMetadataProfile(process.env, (env, cwd) => {
  const t0 = Date.now();
  const p = spawnSync(agy.command, [...agy.prefixArgs, ...args], { env, cwd, encoding: "utf8", timeout: 240_000, windowsHide: true,
    input: args.includes("--version") ? undefined : `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n` });
  return { ms: Date.now() - t0, status: p.status, out: String(p.stdout ?? "") };
});
const version = run(["--version"]).out.trim();
const r = run(["-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", model]);
const events = r.out.split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const steps = events.filter((e) => e.event === "step_update").map((e) => e.step_update);
const sched = steps.find((s) => s.tool_name === "schedule" && s.state === "DONE");
const idx = (pred) => steps.findIndex(pred);
const schedAt = idx((s) => s.tool_name === "schedule" && s.state === "DONE");
const fired = schedAt >= 0 && idx((s, i) => i > schedAt && s.step_type === "system_message") > schedAt;
const answeredAfter = fired && steps.some((s, i) => i > idx((x, j) => j > schedAt && x.step_type === "system_message") && s.step_type === "agent_response" && /FIM/.test(s.text_delta ?? ""));
const result = events.find((e) => e.event === "result")?.result;
// Esperou = o timer disparou (mensagem de sistema depois do schedule), o modelo respondeu a ele e só então veio o result.
const waited = !!sched && fired && answeredAfter && result?.status === "SUCCESS" && r.ms >= DELAY * 1000;
console.log(JSON.stringify({ version, platform: process.platform, model, waited, scheduleDone: !!sched, timerFired: fired, answeredAfterTimer: answeredAfter, resultStatus: result?.status ?? null, elapsedMs: r.ms }, null, 2));
process.exit(waited ? 0 : 1);
