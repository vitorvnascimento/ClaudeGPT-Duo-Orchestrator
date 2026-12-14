// Cérebro Claude (Opus 5.5) → executor Gemini (imagem) → duo apply, pela skill duo-delegate. CONSOME COTA.
// Uso: node tests/e2e/gemini-brain-image.mjs <raiz-do-duo> <dir-descartável> (agy na lista de imagem da plataforma)
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
const [ROOT, BASE] = process.argv.slice(2);
const CLI = join(ROOT, "dist", "src", "cli", "main.js");
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_AGENT_SDK|CLAUDE_EFFORT$|ANTHROPIC_|OPENAI_API|OPENAI_BASE|CODEX_API_KEY$|DUO_)/.test(k)) env[k] = v;
const bin = join(BASE, ".duo-bin"); mkdirSync(bin, { recursive: true });
// sh para o Bash do Claude (no Windows, o Git Bash); .cmd para o resto do Windows.
writeFileSync(join(bin, "duo"), `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, "/")}" "${CLI.replace(/\\/g, "/")}" "$@"\n`, { mode: 0o755 });
if (process.platform === "win32") writeFileSync(join(bin, "duo.cmd"), `@"${process.execPath}" "${CLI}" %*\r\n`);
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ""}`;
// Sem shell: no Windows o claude do npm é um shim .cmd, resolvido para [node, cli.js] como a ponte faz.
const { resolveExecutable } = await import(pathToFileURL(join(ROOT, "dist", "src", "adapters", "resolve.js")).href);
const claude = resolveExecutable("claude", null, env);
if (!claude.ok) { console.error(`claude não encontrado: ${claude.reason}`); process.exit(2); }
const repo = join(BASE, "brain-gemini"); rmSync(repo, { recursive: true, force: true }); mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
git("init", "-q"); git("config", "user.email", "qt@example.com"); git("config", "user.name", "qt"); git("config", "commit.gpgsign", "false");
writeFileSync(join(repo, ".gitignore"), ".duo/\n"); writeFileSync(join(repo, "README.md"), "# demo\n");
git("add", "-A"); git("commit", "-qm", "base");
const init = spawnSync(process.execPath, [CLI, "init", "--apply"], { cwd: repo, env, encoding: "utf8" });
if (init.status !== 0) { console.error(init.stderr); process.exit(2); }
const cfgPath = join(repo, ".duo", "config.json");
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
cfg.executors = { ...(cfg.executors ?? {}), gemini: { ...(cfg.executors?.gemini ?? {}), enabled: true } };
cfg.billing = { profile: "subscription-only", acknowledgeUnverifiableExtraUsage: { claude: true, codex: true, gemini: true } };
writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
git("add", "-A"); git("commit", "-qm", "duo init");
const prompt = "/duo-delegate Crie uma ilustração quadrada estilo flat de um robô simpático acenando, salva em assets/hero.jpg. " +
  "Delegue a arte ao executor Gemini (executor gemini, kind asset, needs image_generation), risk=low, e integre o resultado com duo apply. Siga a skill. " +
  "Ao final responda em uma linha: quem fez a arte, com qual executor, e o taskId.";
const t0 = Date.now();
const r = spawnSync(claude.command, [...claude.prefixArgs, "--settings", JSON.stringify({ disableAllHooks: true }), "-p", prompt, "--output-format", "json", "--model", "claude-opus-5-5", "--permission-mode", "acceptEdits", "--allowedTools", "Bash(node *),Bash(duo *)"], { cwd: repo, env, encoding: "utf8", timeout: 20 * 60_000 });
let brain = null; try { brain = JSON.parse(r.stdout); } catch {}
const runs = join(repo, ".duo", "runs");
const tasks = existsSync(runs) ? readdirSync(runs).flatMap((x) => { const td = join(runs, x, "tasks"); return existsSync(td) ? readdirSync(td).map((t) => join(td, t, "task.json")).filter(existsSync).map((f) => JSON.parse(readFileSync(f, "utf8"))) : []; }) : [];
const art = tasks.find((t) => t.executor === "gemini" && t.kind === "asset" && t.state === "succeeded");
const asset = join(repo, "assets", "hero.jpg");
const sha = existsSync(asset) ? createHash("sha256").update(readFileSync(asset)).digest("hex") : null;
const jpeg = existsSync(asset) && readFileSync(asset).subarray(0, 3).toString("hex") === "ffd8ff";
const checks = {
  brainOk: r.status === 0 && brain?.is_error === false,
  geminiAssetSucceeded: !!art,
  appliedJpeg: jpeg,
  shaMatchesEvidence: !!sha && sha === art?.evidence?.geminiImage?.sha256,
  answerCitesGemini: /gemini/i.test(brain?.result ?? ""),
};
const pass = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ pass, seconds: Math.round((Date.now() - t0) / 1000), checks, tasks: tasks.map((t) => `${t.executor}/${t.model?.requested ?? t.model?.resolved ?? "?"}:${t.kind}:${t.state}`), image: art?.evidence?.geminiImage ?? null, result: (brain?.result ?? r.stderr ?? "").slice(0, 400) }, null, 2));
process.exit(pass ? 0 : 1);
