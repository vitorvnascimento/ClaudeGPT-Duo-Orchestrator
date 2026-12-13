#!/usr/bin/env node
// Hook PreToolUse do agy (supervisor). O agy ≥1.5.25 LIBERA a ferramenta quando o hook sai com erro, estoura o prazo
// ou responde algo que não é uma decisão; só um JSON com decisão e saída 0 bloqueia. Por isso este processo não faz E/S
// de disco nem usa threads: roda a decisão num processo filho (gemini-gate-worker.js), mata o filho no prazo, valida a
// resposta e escreve exatamente uma decisão canônica, sempre com saída 0. A linha do hook (gemini-gate.ts) ainda
// responde a negação se este processo nem subir, e a ponte confere cada passo do stream contra o log do gate.
// Argumentos: allowlist, log, prazo e o filho; no macOS por DUO_GATE_ALLOWLIST/LOG/TIMEOUT/WORKER. A linha do hook
// sempre fixa o filho (o empacotado ou o dos testes): um DUO_GATE_WORKER herdado do ambiente nunca vale.
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const allowPath = process.argv[2] ?? process.env.DUO_GATE_ALLOWLIST ?? "";
const logPath = process.argv[3] ?? process.env.DUO_GATE_LOG ?? "";
const timeoutSec = Number(process.argv[4] ?? process.env.DUO_GATE_TIMEOUT ?? 10);
const bundled = join(dirname(fileURLToPath(import.meta.url)), "gemini-gate-worker.js");
const given = process.argv[5] ?? process.env.DUO_GATE_WORKER ?? "";
const workerPath = given && isAbsolute(given) ? given : bundled;
// Antes do corte do agy (o prazo do hooks.json), com folga para escrever a resposta.
const limitMs = Math.max(1000, (Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : 10) * 1000 - 1500);
const MAX_IN = 64 * 1024 * 1024;
const MAX_OUT = 64 * 1024;

let answered = false;
let child: ChildProcess | null = null;
// Motivo sem aspas, barras invertidas nem controles: a linha do hook no POSIX confere o JSON por padrão de texto.
const clean = (s: string): string => s.replace(/["\\\u0000-\u001f\u007f]/g, " ").slice(0, 300);
function answer(decision: "allow" | "deny", reason = ""): void {
  if (answered) return;
  answered = true;
  try { child?.kill("SIGKILL"); } catch { /* já saiu */ }
  const out = decision === "allow" ? '{"decision":"allow"}' : JSON.stringify({ decision: "deny", reason: clean(reason || "duo-gate: negado") });
  process.stdout.write(out, () => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

setTimeout(() => answer("deny", "duo-gate: prazo do hook esgotado"), limitMs);
// Erro inesperado nunca vira saída ≠ 0 (o agy ≥1.5.25 liberaria; no Windows o cmd somaria a negação a uma resposta já
// escrita): sem resposta ainda, nega; com resposta, só sai com 0.
process.on("uncaughtException", (e) => (answered ? process.exit(0) : answer("deny", `duo-gate: erro: ${e.message}`)));
if (process.platform === "win32") {
  // No Windows o agy mata só o cmd.exe no corte: sem o pai ninguém lê a resposta; o supervisor e o filho saem.
  setInterval(() => {
    try { process.kill(process.ppid, 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") { try { child?.kill("SIGKILL"); } catch { /* já saiu */ } process.exit(0); }
    }
  }, 250);
}
const chunks: Buffer[] = [];
let size = 0;
process.stdin.on("data", (c: Buffer) => {
  size += c.length;
  if (size > MAX_IN) return answer("deny", "duo-gate: chamada grande demais para o gate");
  chunks.push(c);
});
process.stdin.on("error", (e) => answer("deny", `duo-gate: erro: ${e.message}`));
process.stdin.on("end", () => {
  if (answered) return;
  const c = spawn(process.execPath, [workerPath, allowPath, logPath], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  child = c;
  let out = "";
  c.on("error", (e) => answer("deny", `duo-gate: o gate não iniciou: ${e.message}`));
  c.stdout?.setEncoding("utf8");
  c.stdout?.on("data", (d: string) => { out += d; if (out.length > MAX_OUT) answer("deny", "duo-gate: resposta grande demais do gate"); });
  c.on("close", (code, signal) => {
    if (code !== 0) return answer("deny", `duo-gate: o gate caiu (saída ${code ?? signal})`);
    let d: { decision?: unknown; reason?: unknown };
    try { d = JSON.parse(out) as typeof d; } catch { return answer("deny", "duo-gate: resposta inválida do gate"); }
    if (d?.decision === "allow") return answer("allow");
    if (d?.decision === "deny") return answer("deny", typeof d.reason === "string" ? d.reason : "");
    answer("deny", "duo-gate: decisão desconhecida do gate");
  });
  c.stdin?.on("error", () => { /* filho saiu antes de ler: o close responde */ });
  c.stdin?.end(Buffer.concat(chunks));
});
