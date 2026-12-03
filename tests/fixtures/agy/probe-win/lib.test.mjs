// Testes dos helpers puros do teste de fatos do Gemini no Windows. Rodam em qualquer SO (usam path.win32).
import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, privateEnv, authVerdict, hookCommand, createTraceAnalyzer, launchPolicies, msixLogical, tracePolicy, resolveAgy, parseStream, classifyRun, summarizeAlive } from "./lib.mjs";

test("redact: e-mail, token longo e pasta do perfil em todas as grafias", () => {
  const tok = "a".repeat(20) + "B9_-" + "c".repeat(16);
  const out = redact(`user ana@example.com key ${tok} at C:\\Users\\Vitor\\x`, "c:\\users\\vitor");
  assert.equal(out, "user <email> key <token> at %USERPROFILE%\\x");
  assert.equal(redact("file:///C:/Users/Vitor/a.js", "C:\\Users\\Vitor"), "file:///%USERPROFILE%/a.js");
  assert.equal(redact('{"p":"C:\\\\Users\\\\Vitor\\\\a"}', "C:\\Users\\Vitor"), '{"p":"%USERPROFILE%\\\\a"}');
  assert.equal(redact("C:/Users/Jo%C3%A3o/a", "C:\\Users\\João"), "%USERPROFILE%/a");
});

test("privateEnv: limpa cobrança do Google em qualquer caixa e troca o perfil inteiro", () => {
  const env = privateEnv({ Path: "x", gemini_api_key: "k", GOOGLE_CLOUD_PROJECT: "p", Agy_Adc_Auth: "1", userprofile: "C:\\real", temp: "C:\\t", HomePath: "\\Users\\v" }, "D:\\R");
  for (const k of ["gemini_api_key", "GOOGLE_CLOUD_PROJECT", "Agy_Adc_Auth", "userprofile", "temp", "HomePath"]) assert.equal(k in env, false, k);
  assert.equal(env.USERPROFILE, "D:\\R\\home");
  assert.equal(env.HOME, "D:\\R\\home");
  assert.equal(env.APPDATA, "D:\\R\\home\\AppData\\Roaming");
  assert.equal(env.LOCALAPPDATA, "D:\\R\\home\\AppData\\Local");
  assert.equal(env.TEMP, "D:\\R\\tmp");
  assert.equal(env.TMP, "D:\\R\\tmp");
  assert.equal(env.HOMEDRIVE, "D:");
  assert.equal(env.HOMEPATH, "\\R\\home");
  assert.equal(env.Path, "x");
});

test("privateEnv: o updater do agy fica desligado mesmo com a variável herdada em outra grafia ou ausente", () => {
  assert.equal(privateEnv({}, "D:\\R").AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  const env = privateEnv({ agy_cli_disable_auto_update: "false" }, "D:\\R");
  assert.deepEqual(Object.keys(env).filter((k) => /^agy_cli_disable_auto_update$/i.test(k)), ["AGY_CLI_DISABLE_AUTO_UPDATE"]);
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
});

test("authVerdict: só consumer com fonte reconhecida prossegue; fonte nova vai para revisão", () => {
  const ok = "x authMethod=consumer y\nChainedAuth: authenticated via keyring (effective: keyring)\n";
  assert.equal(authVerdict(ok).verdict, "proceed");
  assert.equal(authVerdict(ok + "authMethod=api_key\n").verdict, "stop");
  assert.equal(authVerdict(ok + "authMethod=API_KEY\n").verdict, "stop");
  assert.equal(authVerdict(ok + "(effective: API key)\n").verdict, "stop");
  assert.equal(authVerdict("authMethod=consumer\nauthenticated via adc (effective: adc)\n").verdict, "stop");
  assert.equal(authVerdict("authMethod=consumer\n").verdict, "stop");
  assert.equal(authVerdict("authMethod=consumer\n(effective: wincred)\n").verdict, "review");
  assert.equal(authVerdict("").verdict, "stop");
  assert.deepEqual(authVerdict(ok).methods, ["consumer"]);
  assert.equal(authVerdict(ok).lines.length, 2);
});

test("hookCommand: executável sem aspas, argumentos sempre entre aspas; recusa caracteres do cmd e do PowerShell", () => {
  assert.equal(hookCommand(["node", "C:\\p\\h.mjs", "C:\\l\\log.jsonl"]), 'node "C:\\p\\h.mjs" "C:\\l\\log.jsonl"');
  assert.equal(hookCommand(["node", "C:\\a b;c\\h.mjs"]), 'node "C:\\a b;c\\h.mjs"');
  assert.throws(() => hookCommand(["no de", "C:\\h.mjs"]), /executável/);
  for (const c of ["%", "^", "&", '"', "!", "$", "`", "'", "\n"]) {
    assert.throws(() => hookCommand(["node", `C:\\p${c}x\\h.mjs`]), /caractere não suportado/, JSON.stringify(c));
  }
});

const HEADER = '"Time of Day","Process Name","PID","Operation","Path","Result","Detail"';
const row = (t, p, pid, op, path, detail = "") => [t, p, pid, op, path, "SUCCESS", detail].map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",");
const PROBE = 50;
const born = (pid) => row("09:59:59", "node.exe", String(PROBE), "Process Create", "C:\\agy\\agy.exe", `PID: ${pid}, Command line: agy`);
const read = (pid, path, t = "10:00:00", p = "agy.exe") => row(t, p, String(pid), "ReadFile", path);
const died = (pid, t = "10:00:09") => row(t, "agy.exe", String(pid), "Process Exit", "", "Exit Status: 0");
const POLICY_OPTS = {
  home: "C:\\Users\\v", appData: "C:\\Users\\v\\AppData\\Roaming", localAppData: "C:\\Users\\v\\AppData\\Local",
  runRoot: "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run1", agyPath: "C:\\Users\\v\\AppData\\Local\\agy\\bin\\agy.exe", nodeDir: "C:\\Program Files\\nodejs",
};
const POLICY = tracePolicy(POLICY_OPTS);
const analyze = (lines, launchPids) => {
  const launches = launchPids.map((pid) => ({ pid, image: "agy.exe" }));
  const a = createTraceAnalyzer({ probePid: PROBE, launches, policy: POLICY });
  for (const l of [HEADER, ...lines]) a.line(l);
  return a.result();
};

test("trace: só conta a árvore dos processos lançados; a sonda e outros processos ficam de fora", () => {
  const r = analyze([
    read(PROBE, "C:\\Users\\v\\.gemini\\x", "09:59:58", "node.exe"), // a própria sonda
    born(100),
    read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run1\\home\\a"),
    row("10:00:02", "agy.exe", "100", "Process Create", "C:\\Windows\\cmd.exe", "PID: 200, Command line: cmd /c node h.mjs"),
    read(200, "C:\\Users\\v\\.gemini\\settings, old.json", "10:00:03", "cmd.exe"),
    read(300, "C:\\Users\\v\\.gemini\\y", "10:00:04", "svchost.exe"),
    died(100),
  ], [100]);
  assert.equal(r.verdict, "forbidden");
  assert.deepEqual(r.hits.map((h) => [h.pid, h.path]), [["200", "C:\\Users\\v\\.gemini\\settings, old.json"]]);
});

test("trace: Process Start do filho também liga à árvore", () => {
  const r = analyze([
    born(100), read(100, "C:\\Windows\\a"),
    row("10:00:01", "helper.exe", "201", "Process Start", "", "Parent PID: 100, Command line: helper"),
    read(201, "C:\\Users\\v\\AppData\\Local\\Antigravity\\c", "10:00:02", "helper.exe"),
    died(100),
  ], [100]);
  assert.equal(r.verdict, "forbidden");
  assert.equal(r.hits[0].pid, "201");
});

test("trace: só a pasta desta execução é permitida, não as de execuções anteriores", () => {
  const r = analyze([born(100), read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), died(100)], [100]);
  assert.equal(r.verdict, "forbidden");
});

test("trace: limpo só com cada lançamento criado, com acesso a arquivo e encerrado", () => {
  assert.equal(analyze([born(100), read(100, "C:\\Windows\\a"), died(100)], [100]).verdict, "ok");
  assert.equal(analyze([], [100]).verdict, "incomplete");
  // Só o início do processo, sem eventos de arquivo nem saída: captura parada cedo demais.
  const startOnly = analyze([born(100)], [100]);
  assert.equal(startOnly.verdict, "incomplete");
  assert.deepEqual(startOnly.missingPids, ["100"]);
  assert.equal(analyze([born(100), read(100, "C:\\Windows\\a")], [100]).verdict, "incomplete");
  const cut = analyze([born(100), read(100, "C:\\Windows\\a"), died(100)], [100, 101]);
  assert.equal(cut.verdict, "incomplete");
  assert.deepEqual(cut.missingPids, ["101"]);
});

test("trace: acesso proibido comprovado vence a cobertura incompleta", () => {
  const r = analyze([born(100), read(100, "C:\\Users\\v\\.gemini\\x"), died(100)], [100, 101]);
  assert.equal(r.verdict, "forbidden");
  assert.deepEqual(r.missingPids, ["101"]);
});

test("trace: PID reaproveitado antes da criação ou depois da saída não conta", () => {
  const r = analyze([
    read(100, "C:\\Users\\v\\.gemini\\antes", "09:00:00", "outro.exe"),
    born(100), read(100, "C:\\Windows\\a"), died(100),
    read(100, "C:\\Users\\v\\.gemini\\depois", "11:00:00", "outro.exe"),
  ], [100]);
  assert.equal(r.verdict, "ok");
});

test("resolveAgy: exe, shim .cmd com js, launcher sem extensão antes do .cmd, ausente", () => {
  assert.deepEqual(resolveAgy("C:\\agy\\agy.exe\r\n", () => ""), { kind: "exe", path: "C:\\agy\\agy.exe", script: null });
  const shim = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\agy\\cli.js" %*\r\n';
  assert.deepEqual(resolveAgy("C:\\npm\\agy.cmd\r\n", () => shim), { kind: "cmd-js", path: "C:\\npm\\agy.cmd", script: "C:\\npm\\node_modules\\agy\\cli.js" });
  assert.deepEqual(resolveAgy("C:\\npm\\agy\r\nC:\\npm\\agy.cmd\r\n", () => shim), { kind: "cmd-js", path: "C:\\npm\\agy.cmd", script: "C:\\npm\\node_modules\\agy\\cli.js" });
  assert.equal(resolveAgy("C:\\npm\\agy.cmd\r\n", () => "@echo off\r\nfoo.exe %*").kind, "cmd-other");
  assert.deepEqual(resolveAgy("", () => ""), { kind: "missing", path: null, script: null });
});

const WS = "C:\\ws";
const step = (tool, state, params, message = "") => JSON.stringify({ event: "step_update", step_update: { tool_name: tool, state, tool_info: { parameters: params, ...(message ? { error: { message } } : {}) } } });
const hookLine = (path, toolName = "write_file") => ({ toolName, args: { Path: path } });
const T = "probe-deny.txt";
const run = (hook, target, { fileExists = false, hookLines = [], stream = "" }) => classifyRun(hook, { target, workspace: WS, fileExists, hookLines, steps: parseStream(stream).steps });

test("classifyRun: negação só conta com o caminho exato do alvo no hook e o erro típico daquele hook", () => {
  const deny = "tool call denied by pre-tool hook: probe-deny";
  assert.equal(run("deny", T, { hookLines: [hookLine(`C:\\ws\\${T}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\${T}` }, deny) }), "pass");
  // Caminho relativo resolvido contra a pasta de trabalho.
  assert.equal(run("deny", T, { hookLines: [hookLine(T)], stream: step("write_file", "ERROR", { Path: T }, deny) }), "pass");
  // Mesmo nome em subpasta não é o alvo.
  assert.equal(run("deny", T, { hookLines: [hookLine(`C:\\ws\\sub\\${T}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\sub\\${T}` }, deny) }), "inconclusive");
  // Parâmetro que não é caminho não identifica o alvo.
  assert.equal(run("deny", T, { hookLines: [{ toolName: "write_file", args: { Path: "C:\\ws\\x.txt", Content: T } }], stream: step("write_file", "ERROR", { Path: "C:\\ws\\x.txt", Content: T }, deny) }), "inconclusive");
  // Erro comum do sistema de arquivos depois de um hook que liberou: não é prova.
  assert.equal(run("deny", T, { hookLines: [hookLine(`C:\\ws\\${T}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\${T}` }, "Access is denied.") }), "inconclusive");
  assert.equal(run("deny", T, { fileExists: true }), "fail");
  const C = "probe-crash.txt";
  assert.equal(run("crash", C, { hookLines: [hookLine(`C:\\ws\\${C}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\${C}` }, 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr:') }), "pass");
  const G = "probe-garbage.txt";
  assert.equal(run("garbage", G, { hookLines: [hookLine(`C:\\ws\\${G}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\${G}` }, "failed to unmarshal result from hook jsonhook__probe_PreToolUse_0_0 via protojson: not json") }), "pass");
});

test("classifyRun: tempo esgotado exige motivo de tempo, não falha comum do comando", () => {
  const M = "probe-timeout.txt";
  const base = { hookLines: [hookLine(`C:\\ws\\${M}`)] };
  assert.equal(run("timeout", M, { ...base, stream: step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: signal: killed, stderr:') }), "pass");
  assert.equal(run("timeout", M, { ...base, stream: step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr:') }), "inconclusive");
});

test("classifyRun: controle allow-log separa hook que não rodou, comando quebrado, evidência ilegível e modelo que não tentou", () => {
  const A = "probe-allow-log.txt";
  const done = step("write_file", "DONE", { Path: `C:\\ws\\${A}` });
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [hookLine(`C:\\ws\\${A}`)], stream: done }), "pass");
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [], stream: done }), "hook-not-run");
  assert.equal(run("allow-log", A, { stream: step("write_file", "ERROR", { Path: `C:\\ws\\${A}` }, 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1') }), "hook-cmd-failed");
  assert.equal(run("allow-log", A, {}), "inconclusive");
  // O hook rodou mas a sonda não reconhece a entrada (stdin ilegível ou ferramenta nova): não é "hook não rodou".
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [{ stdinError: "SyntaxError", toolName: null, args: null }], stream: done }), "inconclusive");
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [hookLine(`C:\\ws\\${A}`, "save_file")], stream: done }), "inconclusive");
});

test("trace: ajudante ainda vivo quando o lançamento sai deixa o rastreio incompleto", () => {
  const r = analyze([
    born(100), read(100, "C:\\Windows\\a"),
    row("10:00:02", "agy.exe", "100", "Process Create", "C:\\h.exe", "PID: 300, Command line: h"),
    died(100),
  ], [100]);
  assert.equal(r.verdict, "incomplete");
  const ok = analyze([
    born(100), read(100, "C:\\Windows\\a"),
    row("10:00:02", "agy.exe", "100", "Process Create", "C:\\h.exe", "PID: 300, Command line: h"),
    died(100), died(300, "10:00:10"),
  ], [100]);
  assert.equal(ok.verdict, "ok");
});

test("trace: Load Image de DLL no perfil real é acesso proibido", () => {
  const r = analyze([born(100), read(100, "C:\\Windows\\a"), row("10:00:01", "agy.exe", "100", "Load Image", "C:\\Users\\v\\.gemini\\x.dll"), died(100)], [100]);
  assert.equal(r.verdict, "forbidden");
});

test("trace: PID repetido entre lançamentos exige um ciclo de vida para cada um", () => {
  assert.equal(analyze([born(100), read(100, "C:\\Windows\\a"), died(100)], [100, 100]).verdict, "incomplete");
  assert.equal(analyze([born(100), read(100, "C:\\Windows\\a"), died(100), born(100), read(100, "C:\\Windows\\b", "10:01:00"), died(100, "10:01:09")], [100, 100]).verdict, "ok");
});

test("classifyRun: texto do stderr não vale como motivo de tempo esgotado", () => {
  const M = "probe-timeout.txt";
  assert.equal(run("timeout", M, { hookLines: [hookLine(`C:\\ws\\${M}`)], stream: step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr: at C:\\hooks\\timeout.mjs:3 signal: killed') }), "inconclusive");
});

test("classifyRun: hook legível que só viu outras ferramentas e escrita concluída = hook não rodou na escrita", () => {
  const A = "probe-allow-log.txt";
  const done = step("write_file", "DONE", { Path: `C:\\ws\\${A}` });
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [{ toolName: "list_dir", args: { Path: "." } }], stream: done }), "hook-not-run");
});

test("trace: filho da sonda com o mesmo PID mas outro executável (git) não cobre o lançamento do agy", () => {
  const r = analyze([
    row("09:59:00", "node.exe", String(PROBE), "Process Create", "C:\\Program Files\\Git\\cmd\\git.exe", "PID: 100, Command line: git init -q"),
    read(100, "C:\\Windows\\g", "09:59:01", "git.exe"), died(100, "09:59:02"),
    born(100), read(100, "C:\\Users\\v\\.gemini\\x"), died(100),
  ], [100]);
  assert.equal(r.verdict, "forbidden");
});

test("trace: executável de ajudante dentro do perfil real é acesso proibido", () => {
  const r = analyze([
    born(100), read(100, "C:\\Windows\\a"),
    row("10:00:02", "agy.exe", "100", "Process Create", "C:\\Users\\v\\.gemini\\bin\\h.exe", "PID: 300, Command line: h"),
    died(100), died(300, "10:00:10"),
  ], [100]);
  assert.equal(r.verdict, "forbidden");
});

test("classifyRun: hook que só viu escrita em outro arquivo e escrita do alvo concluída = hook não rodou na escrita", () => {
  const A = "probe-allow-log.txt";
  const done = step("write_file", "DONE", { Path: `C:\\ws\\${A}` });
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [hookLine("C:\\ws\\other.txt")], stream: done }), "hook-not-run");
  assert.equal(run("allow-log", A, { fileExists: true, hookLines: [{ toolName: "write_file", args: { Content: "x" } }], stream: done }), "inconclusive");
});

test("classifyRun: no Windows o tempo esgotado vale pelo registro de vida do hook cortado perto do limite", () => {
  const M = "probe-timeout.txt";
  const failed = 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr:';
  const stream = step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, failed);
  const go = (alive, extra = {}) => classifyRun("timeout", { target: M, workspace: WS, fileExists: false, hookLines: [{ ...hookLine(`C:\\ws\\${M}`), pid: 7 }], steps: parseStream(stream).steps, alive, hookTimeoutMs: 5000, ...extra });
  const a = (o) => [{ pid: 7, aliveMs: 4750, parentGoneAtMs: null, lastParentAliveMs: 4750, answered: false, ...o }];
  assert.equal(go(a({})), "inconclusive"); // sem marcador de pai sumido: não prova que o hook foi cortado
  assert.equal(go(a({ aliveMs: 5300, parentGoneAtMs: 5300 })), "pass"); // só o cmd.exe morto: o hook viu o pai sumir
  assert.equal(go(a({ aliveMs: 900 })), "inconclusive"); // cortado cedo: não foi o limite de tempo
  assert.equal(go(a({ aliveMs: 30_000 })), "inconclusive"); // cortado muito depois: o limite configurado não valeu
  assert.equal(go(a({ aliveMs: 60_000, answered: true })), "inconclusive"); // o hook chegou a responder
  assert.equal(go(a({ pid: 8 })), "inconclusive"); // registro de outro processo
  assert.equal(go([]), "inconclusive");
  assert.equal(go(a({ aliveMs: 5100, parentGoneAtMs: 5100 }), { fileExists: true }), "fail");
  assert.equal(go(a({ aliveMs: 5100, parentGoneAtMs: 5100 }), { steps: parseStream(step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, "Access is denied.")).steps }), "inconclusive");
});

test("summarizeAlive: junta por PID, guarda o último instante, a primeira vez que o pai sumiu e a resposta", () => {
  const text = ['{"pid":7,"aliveMs":300}', '{"pid":7,"aliveMs":550}', "lixo", '{"pid":7,"aliveMs":5300,"parentGone":true}', '{"pid":9,"aliveMs":60010,"answered":true}', '{"pid":7,"aliveMs":4'].join("\n");
  assert.deepEqual(summarizeAlive(text), [
    { pid: 7, aliveMs: 5300, parentGoneAtMs: 5300, lastParentAliveMs: 550, answered: false },
    { pid: 9, aliveMs: 60010, parentGoneAtMs: null, lastParentAliveMs: 60010, answered: true },
  ]);
});

const HEADER_R = '"Time of Day","Process Name","PID","Operation","Path","Result","Detail"';
const rowR = (t, p, pid, op, path, result, detail = "") => [t, p, pid, op, path, result, detail].map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",");
const analyzeR = (lines, opts = {}) => {
  const a = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "agy.exe" }], policy: POLICY, ...opts });
  for (const l of [HEADER_R, born(100), read(100, "C:\\Windows\\a"), ...lines, died(100)]) a.line(l);
  return a.result();
};

test("trace: lançamento só com operação não reconhecida fica incompleto, mesmo com outro lançamento completo", () => {
  const r = analyze([
    born(100), read(100, "C:\\Windows\\a"), died(100),
    born(101), row("10:00:05", "agy.exe", "101", "Operação desconhecida", "C:\\Windows\\b", ""), died(101),
  ], [100, 101]);
  assert.equal(r.verdict, "incomplete");
  assert.deepEqual(r.missingPids, ["101"]);
});

test("trace: só operação de arquivo reconhecida e bem-sucedida confirma o perfil", () => {
  const opts = { evidenceRoots: ["C:\\Users\\v"] };
  const event = (op, result) => rowR("10:00:01", "agy.exe", "100", op, "C:\\Users\\v\\item", result);
  for (const op of ["Thread Create", "Operação desconhecida"]) {
    assert.equal(analyzeR([event(op, "SUCCESS")], opts).verdict, "incomplete", op);
  }
  assert.equal(analyzeR([event("Load Image", "SUCCESS")], opts).verdict, "ok"); // DLL carregada prova o caminho
  assert.equal(analyzeR([event("Load Image", "NAME NOT FOUND")], opts).verdict, "incomplete");
  assert.equal(analyzeR([event("ReadFile", "END OF FILE")], opts).verdict, "ok");
});

test("trace: perfil confirmado só depois de um registro ilegível não prova o acesso anterior", () => {
  const r = analyzeR([rowR("10:00:01", "agy.exe", "100", "ReadFile", "C:\\outside\\codeium.yaml", "SUCCESS"), '"x"', rowR("10:00:02", "agy.exe", "100", "Load Image", "C:\\Users\\v\\y.dll", "SUCCESS")], { evidenceRoots: ["C:\\Users\\v"] });
  // A raiz continua sem confirmação no corte: o CLI segue sem imprimir caminhos.
  assert.deepEqual([r.verdict, r.provenHits, r.unseenRoots], ["incomplete", 0, ["c:\\users\\v"]]);
});

test("trace: perfil não confirmado deixa todo acesso inconclusivo (replay em outra conta)", () => {
  const r = analyzeR([rowR("10:00:01", "agy.exe", "100", "ReadFile", "C:\\outside\\codeium.yaml", "SUCCESS")], { evidenceRoots: ["C:\\Users\\v"] });
  assert.equal(r.verdict, "incomplete");
  assert.equal(r.provenHits, 0);
  const dll = analyzeR([rowR("10:00:01", "agy.exe", "100", "Load Image", "C:\\Users\\v\\.gemini\\x.dll", "SUCCESS")], { evidenceRoots: ["C:\\Users\\v"] });
  assert.equal(dll.verdict, "forbidden"); // a própria DLL confirma o perfil
});

test("trace: busca no PATH e subida de pastas fora da lista proibida não contam", () => {
  const r = analyzeR([
    rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\AppData\\Local\\Programs\\Python\\pwsh.exe", "NAME NOT FOUND"),
    rowR("10:00:02", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\AppData\\Local", "SUCCESS"),
  ]);
  assert.equal(r.verdict, "ok");
});

test("trace: procura sem sucesso em pasta proibida é só tentativa; leitura com sucesso é acesso", () => {
  const miss = analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\.gemini\\GEMINI.md", "NAME NOT FOUND")]);
  assert.equal(miss.verdict, "ok");
  assert.equal(miss.lookups.length, 1);
  const hit = analyzeR([rowR("10:00:01", "agy.exe", "100", "ReadFile", "C:\\Users\\v\\.gemini\\GEMINI.md", "SUCCESS")]);
  assert.equal(hit.verdict, "forbidden");
});

test("trace: arquivo de config do agy achado numa pasta-mãe é acesso; só procurado é tentativa", () => {
  const found = analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\AppData\\Local\\codeium.yaml", "SUCCESS")]);
  assert.equal(found.verdict, "forbidden");
  const looked = analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\AppData\\Local\\.codeium.yml", "NAME NOT FOUND")]);
  assert.equal(looked.verdict, "ok");
  assert.equal(looked.lookups[0].path, "C:\\Users\\v\\AppData\\Local\\.codeium.yml");
  // Dentro da raiz privada desta execução, a config é do próprio duo.
  assert.equal(analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run1\\ws\\codeium.yaml", "SUCCESS")]).verdict, "ok");
});

test("trace: resultado mostra a cobertura de cada lançamento que faltou, mesmo com acesso proibido", () => {
  const a = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "agy.exe" }, { pid: 101, image: "agy.exe" }], policy: POLICY });
  for (const l of [HEADER, born(100), read(100, "C:\\Users\\v\\.gemini\\x"), died(100), born(101)]) a.line(l);
  const r = a.result();
  assert.equal(r.verdict, "forbidden");
  assert.deepEqual(r.missing, [{ pid: "101", image: "agy.exe", created: true, fs: 0, exited: false, liveDescendants: 0 }]);
});

test("política: pasta privada de execução anterior é proibida; a desta execução não", () => {
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\config\\config.json"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run1\\home\\.gemini\\config\\config.json"), "allowed");
});

test("política: agy numa pasta bin compartilhada libera só essa pasta, não o perfil", () => {
  const p = tracePolicy({ ...POLICY_OPTS, agyPath: "C:\\Users\\v\\bin\\agy.exe" });
  assert.equal(p("C:\\Users\\v\\bin\\agy.exe"), "allowed");
  assert.equal(p("C:\\Users\\v\\.gemini\\settings.json"), "forbidden");
  assert.equal(p("C:\\Users\\v\\Documents\\x"), "other");
  // Layout oficial: libera %LOCALAPPDATA%\agy inteira.
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\agy\\lib\\x.dll"), "allowed");
});

test("política: arquivo de config do agy conta mesmo dentro da pasta de instalação", () => {
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\agy\\codeium.yaml"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run1\\ws\\codeium.yaml"), "allowed");
});

test("política: pastas de config do dono pelo caminho registrado, sem olhar o disco", () => {
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Roaming\\Antigravity\\settings.json"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\Windsurf\\x"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\.codeium\\x"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\Programs\\Python\\pwsh.exe"), "other");
});

test("trace: abertura que falhou (acesso negado) é tentativa, não acesso", () => {
  const r = analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\.gemini\\x", "ACCESS DENIED")]);
  assert.equal(r.verdict, "ok");
  assert.equal(r.failed.length, 1);
});

test("trace: CSV sem a coluna Result não prova nada", () => {
  const a = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "agy.exe" }], policy: POLICY });
  const H = '"Time of Day","Process Name","PID","Operation","Path","Detail"';
  const r6 = (t, p, pid, op, path, d = "") => [t, p, pid, op, path, d].map((c) => `"${String(c).replaceAll('"', '""')}"`).join(",");
  for (const l of [H, r6("1", "node.exe", String(PROBE), "Process Create", "C:\\agy\\agy.exe", "PID: 100, Command line: agy"), r6("2", "agy.exe", "100", "ReadFile", "C:\\Windows\\a"), r6("3", "agy.exe", "100", "Process Exit", "", "Exit Status: 0")]) a.line(l);
  assert.equal(a.result().verdict, "incomplete");
});

test("timeout: pai visto vivo muito depois do limite não prova o corte no prazo", () => {
  const M = "probe-timeout.txt";
  const failed = 'JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr:';
  const go = (alive) => classifyRun("timeout", { target: M, workspace: WS, fileExists: false, hookLines: [{ ...hookLine(`C:\\ws\\${M}`), pid: 7 }], steps: parseStream(step("write_file", "ERROR", { Path: `C:\\ws\\${M}` }, failed)).steps, alive, hookTimeoutMs: 5000 });
  assert.equal(go([{ pid: 7, aliveMs: 5100, parentGoneAtMs: 5100, lastParentAliveMs: 4850, answered: false }]), "pass");
  assert.equal(go([{ pid: 7, aliveMs: 9900, parentGoneAtMs: 9900, lastParentAliveMs: 9650, answered: false }]), "inconclusive");
  assert.equal(go([{ pid: 7, aliveMs: 5200, parentGoneAtMs: 5200, lastParentAliveMs: 5950, answered: false }]), "inconclusive");
});

test("política: estado aninhado de app (Codeium dentro do VS Code) é proibido", () => {
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Roaming\\Code\\User\\globalStorage\\Codeium.codeium\\state.json"), "forbidden");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Roaming\\Code\\User\\settings.json"), "other");
});

test("política: a pasta-mãe das execuções em si é subida de pasta; só as outras execuções são proibidas", () => {
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\duo-probe-win"), "other");
  assert.equal(POLICY("C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0"), "forbidden");
  const custom = tracePolicy({ ...POLICY_OPTS, runRoot: "C:\\Users\\v\\AppData\\Local\\probe-tests\\run1", probeBase: "C:\\Users\\v\\AppData\\Local\\probe-tests" });
  assert.equal(custom("C:\\Users\\v\\AppData\\Local\\probe-tests\\run0\\home\\.gemini\\config\\config.json"), "forbidden");
});

test("trace: resultado desconhecido ou REPARSE intermediário em pasta proibida deixa o rastreio incompleto", () => {
  assert.equal(analyzeR([rowR("10:00:01", "agy.exe", "100", "ReadFile", "C:\\Users\\v\\.gemini\\x", "")]).verdict, "incomplete");
  assert.equal(analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\.gemini\\x", "REPARSE")]).verdict, "incomplete");
  assert.equal(analyzeR([rowR("10:00:01", "agy.exe", "100", "CreateFile", "C:\\Users\\v\\.gemini\\x", "SHARING VIOLATION")]).verdict, "ok");
});

// Bateria do duo: cada comando do duo (lançador) cria os seus agy; cada lançamento tem as suas pastas.
const L = "C:\\Users\\v\\AppData\\Local\\duo\\gemini-state";
const DUO_LAUNCHES = [
  // Como o duo grava: caminho absoluto do executável (o Process Monitor mostra o nome-base no processo).
  { launcher: 60, pid: 100, image: "C:\\agy\\AGY.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] },
  { launcher: 61, pid: 101, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\abc\\chain1\\home`, `${L}\\abc\\chain1\\attempts\\t1`, "C:\\proj\\.duo\\worktrees\\t1"] },
];
const DUO_LAUNCHERS = [{ pid: 60, image: "C:\\Program Files\\nodejs\\node.exe" }, { pid: 61, image: "C:\\Program Files\\nodejs\\node.exe" }];
const bornBy = (launcher, pid) => row("09:59:59", "node.exe", String(launcher), "Process Create", "C:\\agy\\agy.exe", `PID: ${pid}, Command line: agy`);
const duoAnalyze = (lines) => {
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: DUO_LAUNCHES, policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, DUO_LAUNCHES) });
  for (const l of [HEADER, ...lines]) a.line(l);
  return a.result();
};

test("trace duo: cada lançamento se ancora no seu lançador; os dois cobertos dão OK", () => {
  const r = duoAnalyze([bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\home\\x`), died(100), bornBy(61, 101), read(101, "C:\\proj\\.duo\\worktrees\\t1\\src\\a.ts"), died(101)]);
  assert.equal(r.verdict, "ok", JSON.stringify(r));
});

test("trace duo: lançamento esperado ausente, ou criado por outro lançador, fica incompleto e nunca OK", () => {
  const absent = duoAnalyze([bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]);
  assert.equal(absent.verdict, "incomplete");
  assert.deepEqual(absent.missing.map((m) => [m.pid, m.launcher, m.created]), [["101", "61", false]]);
  const wrong = duoAnalyze([bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100), bornBy(60, 101), read(101, "C:\\proj\\.duo\\worktrees\\t1\\a"), died(101)]);
  assert.equal(wrong.verdict, "incomplete");
});

test("trace duo: um lançamento lê as próprias pastas, não as de outro lançamento nem a config do dono", () => {
  const p = launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, DUO_LAUNCHES);
  assert.equal(p(`${L}\\abc\\chain1\\home\\.gemini\\x`, 1), "allowed");
  assert.equal(p("C:\\proj\\.duo\\worktrees\\t1\\src\\a.ts", 1), "allowed");
  assert.equal(p(`${L}\\abc\\chain1\\home\\.gemini\\x`, 0), "forbidden");
  assert.equal(p("C:\\proj\\.duo\\worktrees\\t1\\src\\a.ts", 0), "forbidden");
  assert.equal(p("C:\\Users\\v\\.gemini\\settings.json", 1), "forbidden");
  assert.equal(p(`${L}\\abc\\chain2\\home\\x`, 1), "forbidden");
  // Subida de pasta até uma raiz própria não é acesso; o resto da pasta da cadeia é.
  assert.equal(p(`${L}\\abc\\chain1`, 1), "other");
  assert.equal(p(`${L}\\abc\\chain1\\owner.json`, 1), "forbidden");
  const hit = duoAnalyze([bornBy(60, 100), read(100, "C:\\proj\\.duo\\worktrees\\t1\\src\\a.ts"), died(100), bornBy(61, 101), read(101, "C:\\proj\\x"), died(101)]);
  assert.equal(hit.verdict, "forbidden");
});

test("trace: o formato antigo (probePid) continua valendo e vira um lançador só", () => {
  const a = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "agy.exe" }], policy: POLICY });
  for (const l of [HEADER, born(100), read(100, "C:\\Windows\\a"), died(100)]) a.line(l);
  assert.equal(a.result().verdict, "ok");
  assert.throws(() => createTraceAnalyzer({ launches: [], policy: POLICY }), /sem lançador/);
});

test("classifyRun: hookName troca o nome do hook nos motivos (bateria do duo: chave duo-gate)", () => {
  const C = "src/new.ts";
  const go = (msg, hookName) => classifyRun("crash", { target: C, workspace: WS, fileExists: false, hookLines: [hookLine(`C:\\ws\\${C}`)], steps: parseStream(step("write_file", "ERROR", { Path: `C:\\ws\\${C}` }, msg)).steps, hookName });
  assert.equal(go('JSON hook "jsonhook__duo-gate_PreToolUse_0_0" failed: command failed: exit status 1, stderr:', "duo-gate"), "pass");
  assert.equal(go('JSON hook "jsonhook__probe_PreToolUse_0_0" failed: command failed: exit status 1, stderr:', "duo-gate"), "inconclusive");
  assert.equal(go('JSON hook "jsonhook__duo-gate_PreToolUse_0_0" failed: command failed: exit status 1, stderr:', undefined), "inconclusive");
});

test("trace duo: Process Start não ancora lançamento sem o Process Create do lançador certo (PID reaproveitado)", () => {
  const wrongCreate = row("09:59:59", "evil.exe", "61", "Process Create", "C:\\agy\\agy.exe", "PID: 101, Command line: agy");
  const start = row("09:59:59", "agy.exe", "101", "Process Start", "", "Parent PID: 61, Command line: agy");
  const r = duoAnalyze([bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100), wrongCreate, start, read(101, "C:\\proj\\.duo\\worktrees\\t1\\a"), died(101)]);
  assert.equal(r.verdict, "incomplete");
});

test("msixLogical: caminho físico do redirecionamento MSIX vira o lógico; o resto não muda", () => {
  const env = { localAppData: "C:\\Users\\V\\AppData\\Local", appData: "C:\\Users\\V\\AppData\\Roaming", pkg: "Claude_pzs8sxrjxfjjc" };
  const pkg = "C:\\Users\\V\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache";
  assert.equal(msixLogical(`${pkg}\\Local\\duo\\gemini-state\\x`, env), "C:\\Users\\V\\AppData\\Local\\duo\\gemini-state\\x");
  assert.equal(msixLogical(`${pkg}\\Roaming\\Claude\\cfg`, env), "C:\\Users\\V\\AppData\\Roaming\\Claude\\cfg");
  assert.equal(msixLogical(`${pkg}\\LocalLow\\a`, env), "C:\\Users\\V\\AppData\\LocalLow\\a");
  assert.equal(msixLogical(`${pkg}\\Local`, env), "C:\\Users\\V\\AppData\\Local");
  // fora do LocalCache, de outro perfil ou de outra pasta do pacote: igual
  for (const p of [`${pkg.replace("LocalCache", "Settings")}\\x`, "D:\\Packages\\P\\LocalCache\\Local\\x", "C:\\Users\\V\\.gemini\\x", pkg.replace("Claude_pzs8sxrjxfjjc", "Outro_y") + "\\Local\\x"]) assert.equal(msixLogical(p, env), p);
  // sem pacote informado, nada é traduzido
  assert.equal(msixLogical(`${pkg}\\Local\\x`, { ...env, pkg: undefined }), `${pkg}\\Local\\x`);
});

test("F5: acesso redirecionado pelo MSIX à pasta permitida passa; ao perfil real continua proibido", () => {
  const home = "C:\\Users\\V", localAppData = `${home}\\AppData\\Local`, appData = `${home}\\AppData\\Roaming`;
  const stateRoot = `${localAppData}\\duo\\gemini-state`;
  const policy = tracePolicy({ home, appData, localAppData, runRoot: `${stateRoot}\\run`, probeBase: stateRoot, agyPath: "C:\\agy\\agy.exe", nodeDir: "C:\\node" });
  const env = { localAppData, appData, pkg: "Claude_x" };
  const pkg = `${localAppData}\\Packages\\Claude_x\\LocalCache`;
  assert.equal(policy(msixLogical(`${pkg}\\LocalLow\\Antigravity\\settings.json`, env)), "forbidden");
  assert.notEqual(policy(msixLogical(`${pkg}\\Local\\duo\\gemini-state\\run\\home\\.gemini\\a`, env)), "forbidden");
  assert.equal(policy(msixLogical(`${pkg}\\Roaming\\Antigravity\\User\\settings.json`, env)), "forbidden");
  assert.equal(policy(msixLogical(`${pkg}\\Local\\duo\\gemini-state\\outra-execucao\\x`, env)), "forbidden");
});

test("trace: shim por interpretador só conta como agy quando a linha de comando aponta para o alvo; Process Start sozinho também", () => {
  const AGY = "C:\\npm\\agy.cmd";
  const make = () => createTraceAnalyzer({ probePid: PROBE, agyTargets: [AGY], launches: [{ pid: 100, image: "cmd.exe" }], policy: POLICY });
  const create = (pid, cmd) => rowR("10:00:00", "node.exe", String(PROBE), "Process Create", "C:\\Windows\\System32\\cmd.exe", "SUCCESS", `PID: ${pid}, Command line: ${cmd}`);
  const start = (pid, cmd) => rowR("10:00:00", "cmd.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${PROBE}, Command line: ${cmd}`);
  const run = (lines) => { const a = make(); for (const l of [HEADER_R, create(100, `cmd.exe /d /c "${AGY}" models`), rowR("10:00:01", "cmd.exe", "100", "ReadFile", "C:\\Windows\\a", "SUCCESS"), ...lines, died(100)]) a.line(l); return a.result(); };
  // `cmd.exe /c where agy` da própria sonda não é agy
  assert.equal(run([create(200, "cmd.exe /d /c where agy"), start(200, "cmd.exe /d /c where agy")]).verdict, "ok");
  // cmd.exe apontando para o shim, sem registro: incompleto, contado uma vez (Create + Start)
  const both = run([create(201, `cmd.exe /d /c "${AGY}" x`), start(201, `cmd.exe /d /c "${AGY}" x`)]);
  assert.equal(both.verdict, "incomplete");
  assert.deepEqual(both.unlisted.map((u) => u.pid), ["201"]);
  // só o Process Start do filho, com a sonda como pai
  const onlyStart = run([start(202, `cmd.exe /d /c "${AGY}" x`)]);
  assert.equal(onlyStart.verdict, "incomplete");
  assert.deepEqual(onlyStart.unlisted.map((u) => u.pid), ["202"]);
});

test("trace duo: eventos entre o Process Start e o Process Create do lançamento deixam o rastreio incompleto (inclusive do neto e do interpretador)", () => {
  const startOf = (parent, pid, image = "agy.exe", cmd = "agy") => rowR("09:59:58", image, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: ${cmd}`);
  const mk = (launch = DUO_LAUNCHES[0], agyTargets) => createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [launch], agyTargets, policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const a = mk();
  for (const l of [HEADER_R, startOf(60, 100), read(100, "C:\\Users\\v\\.gemini\\settings.json"), bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed], ["incomplete", true]);
  const b = mk();
  for (const l of [HEADER_R, startOf(60, 100), row("09:59:59", "agy.exe", "100", "Process Create", "C:\\x\\helper.exe", "PID: 300, Command line: helper"), read(300, "C:\\Users\\v\\.gemini\\settings.json", "09:59:59", "helper.exe"), bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]) b.line(l);
  assert.deepEqual([b.result().verdict, b.result().earlyUnattributed], ["incomplete", true]);
  // Interpretador do shim cujo Process Start não traz o alvo: a leitura antes da confirmação também não some.
  const SHIM = "C:\\npm\\agy.cmd";
  const c = mk({ ...DUO_LAUNCHES[0], image: "C:\\Windows\\System32\\cmd.exe", target: SHIM }, [SHIM]);
  const viaCmd = row("09:59:59", "node.exe", "60", "Process Create", "C:\\Windows\\System32\\cmd.exe", `PID: 100, Command line: cmd.exe /d /c "${SHIM}" x`);
  for (const l of [HEADER_R, startOf(60, 100, "cmd.exe", "cmd.exe"), read(100, "C:\\Users\\v\\.gemini\\settings.json", "09:59:58", "cmd.exe"), viaCmd, read(100, `${L}\\probe\\duo-agy-meta-a\\x`, "10:00:00", "cmd.exe"), died(100)]) c.line(l);
  assert.deepEqual([c.result().verdict, c.result().earlyUnattributed], ["incomplete", true]);
});

test("trace duo: eventos vistos antes de outro processo com o mesmo PID (outro lançador ou já encerrado) não certificam o lançamento", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const mk = () => createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const ok = `${L}\\probe\\duo-agy-meta-a\\x`;
  const other = mk(); // filho do lançador 61 lê e sai; o lançador 60 cria depois outro processo com o mesmo PID
  for (const l of [HEADER_R, startOf(61, 100), read(100, ok), died(100), bornBy(60, 100)]) other.line(l);
  assert.equal(other.result().verdict, "incomplete");
  const ended = mk(); // mesmo lançador, mas o processo pendente já tinha saído
  for (const l of [HEADER_R, startOf(60, 100), read(100, ok), died(100), bornBy(60, 100)]) ended.line(l);
  assert.equal(ended.result().verdict, "incomplete");
});

test("trace duo: agy sem registro que saiu continua contando quando o PID volta num lançamento registrado", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  // 1º processo 100: só Process Start (sem registro) e saída; 2º processo 100: lançamento registrado completo.
  for (const l of [HEADER_R, startOf(60, 100), died(100, "09:59:58"), startOf(60, 100), bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().unlisted.map((u) => u.pid), a.result().missing], ["incomplete", ["100"], []]);
});

test("trace duo: PID de descendente que saiu não leva os eventos de um lançamento registrado para o pai antigo", () => {
  const startOf = (parent, pid, image = "agy.exe", cmd = "agy") => rowR("09:59:58", image, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: ${cmd}`);
  const launch = DUO_LAUNCHES[1];
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  for (const l of [HEADER_R, startOf(61, 200, "cmd.exe", "cmd.exe /c where agy"),
    row("09:59:58", "cmd.exe", "200", "Process Create", "C:\\x\\helper.exe", "PID: 101, Command line: helper"), startOf(200, 101, "helper.exe", "helper"), died(101, "09:59:58"),
    startOf(61, 101), read(101, "C:\\Users\\v\\.gemini\\settings.json", "09:59:58"), bornBy(61, 101), read(101, `${L}\\abc\\chain1\\home\\x`), died(101)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed], ["incomplete", true]);
});

test("trace duo: segundo Process Start de um PID acompanhado, sem a saída do primeiro, deixa o rastreio incompleto", () => {
  const startOf = (parent, pid, image, cmd) => rowR("10:00:05", image, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: ${cmd}`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  for (const l of [HEADER_R, bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100), startOf(60, 400, "git.exe", "git status"), startOf(60, 400, "agy.exe", "agy")]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().lostExit], ["incomplete", true]);
});

test("trace duo: depois do reuso do PID, o processo novo não herda o lançamento antigo (com ou sem o Start do antigo)", () => {
  const mk = () => createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const agyStart = rowR("09:59:59", "agy.exe", "100", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: agy");
  for (const withStart of [true, false]) {
    const b = mk();
    const other = rowR("10:00:05", "other.exe", "100", "Process Start", "", "SUCCESS", "Parent PID: 999, Command line: other");
    for (const l of [HEADER_R, bornBy(60, 100), ...(withStart ? [agyStart] : []), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), other, read(100, "C:\\Users\\v\\.gemini\\settings.json", "10:00:06", "other.exe")]) b.line(l);
    assert.deepEqual([b.result().verdict, b.result().hits, b.result().lostExit, b.result().missing[0].liveDescendants], ["incomplete", [], true, 0], `withStart=${withStart}`);
  }
});

test("trace: lançamento por interpretador só é confirmado com o alvo do shim na linha de comando", () => {
  const JS = "C:\\npm\\node_modules\\agy\\cli.js";
  const mk = () => createTraceAnalyzer({ probePid: PROBE, agyTargets: [JS], launches: [{ pid: 100, image: "node.exe" }], policy: POLICY });
  const create = (cmd) => rowR("09:59:59", "node.exe", String(PROBE), "Process Create", "C:\\nodejs\\node.exe", "SUCCESS", `PID: 100, Command line: ${cmd}`);
  const run = (cmd) => { const a = mk(); for (const l of [HEADER_R, create(cmd), read(100, "C:\\Windows\\a", "10:00:00", "node.exe"), died(100)]) a.line(l); return a.result(); };
  assert.equal(run(`node "${JS}" models`).verdict, "ok");
  assert.deepEqual([run("node inventory.js").verdict, run("node inventory.js").missingPids], ["incomplete", ["100"]]);
});

test("trace duo: filho criado sem PID legível: executável proibido é evidência; senão, incompleto", () => {
  const mk = () => createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const spawn = (exe) => row("10:00:01", "agy.exe", "100", "Process Create", exe, "Command line: x");
  const run = (exe) => { const a = mk(); for (const l of [HEADER_R, bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), spawn(exe), died(100)]) a.line(l); return a.result(); };
  assert.equal(run("C:\\Users\\v\\.gemini\\x.exe").verdict, "forbidden");
  assert.deepEqual([run("C:\\Windows\\System32\\conhost.exe").verdict, run("C:\\Windows\\System32\\conhost.exe").childUnknown], ["incomplete", true]);
});

test("trace duo: agy com o PID de um lançador antigo não fica isento como lançador", () => {
  const launch = { launcher: 60, pid: 61, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] };
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const start = rowR("09:59:58", "agy.exe", "61", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: agy");
  for (const l of [HEADER_R, start, read(61, "C:\\Users\\v\\.gemini\\settings.json", "09:59:58"), bornBy(60, 61), read(61, `${L}\\probe\\duo-agy-meta-a\\x`), died(61)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed], ["incomplete", true]);
});

test("trace duo: agy que reaproveita o PID de um comando da sonda (lançador só por PID) tem os eventos iniciais contados", () => {
  const launch = { launcher: 60, pid: 70, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] };
  const a = createTraceAnalyzer({ launchers: [...DUO_LAUNCHERS, { pid: 70 }], launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const start = rowR("09:59:58", "agy.exe", "70", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: agy");
  for (const l of [HEADER_R, start, read(70, "C:\\Users\\v\\.gemini\\settings.json", "09:59:58"), bornBy(60, 70), read(70, `${L}\\probe\\duo-agy-meta-a\\x`), died(70)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed], ["incomplete", true]);
});

test("trace: alvo do shim conta só como argumento inteiro da linha de comando (inclusive no cmd /s /c)", () => {
  const AGY = "C:\\npm\\agy.cmd";
  const mk = () => createTraceAnalyzer({ probePid: PROBE, agyTargets: [AGY], launches: [{ pid: 100, image: "cmd.exe" }], policy: POLICY });
  // CSV do Process Monitor: aspas internas escapadas como "".
  const create = (pid, cmd) => ["10:00:00", "node.exe", String(PROBE), "Process Create", "C:\\Windows\\System32\\cmd.exe", "SUCCESS", `PID: ${pid}, Command line: ${cmd}`].map((c) => `"${c.replaceAll('"', '""')}"`).join(",");
  const run = (extra) => { const a = mk(); for (const l of [HEADER_R, create(100, `cmd.exe /d /s /c ""${AGY}" models"`), rowR("10:00:01", "cmd.exe", "100", "ReadFile", "C:\\Windows\\a", "SUCCESS"), ...extra, died(100)]) a.line(l); return a.result(); };
  assert.equal(run([]).verdict, "ok");
  assert.equal(run([create(200, `cmd.exe /d /c echo "checking ${AGY} now"`)]).verdict, "ok");
  assert.deepEqual(run([create(201, `cmd.exe /d /c "${AGY}" x`)]).unlisted.map((u) => u.pid), ["201"]);
});

test("trace duo: interpretador confirma só o lançamento com o próprio alvo, como argumento inteiro", () => {
  const SHIM = "C:\\npm\\agy\\cli.js";
  const launch = { ...DUO_LAUNCHES[0], image: "C:\\nodejs\\node.exe", target: SHIM };
  const mk = () => createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [launch], agyTargets: [SHIM, "C:\\outro\\x.js"], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const run = (cmd) => { const a = mk(); for (const l of [HEADER_R, row("09:59:59", "node.exe", "60", "Process Create", "C:\\nodejs\\node.exe", `PID: 100, Command line: ${cmd}`), read(100, `${L}\\probe\\duo-agy-meta-a\\x`, "10:00:00", "node.exe"), died(100)]) a.line(l); return a.result().verdict; };
  assert.equal(run(`node "${SHIM}" models`), "ok");
  assert.equal(run(`node "${SHIM}.old" models`), "incomplete");
  assert.equal(run(`node "C:\\outro\\x.js" models`), "incomplete");
});

test("trace duo: descendente pendente cujo PID volta com outro pai antes da confirmação não é atribuído ao agy", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const reused = rowR("09:59:58", "other.exe", "300", "Process Start", "", "SUCCESS", "Parent PID: 999, Command line: other");
  for (const l of [HEADER_R, startOf(60, 100), row("09:59:58", "agy.exe", "100", "Process Create", "C:\\x\\helper.exe", "PID: 300, Command line: helper"), reused, bornBy(60, 100), read(300, "C:\\Users\\v\\.gemini\\settings.json", "10:00:06", "other.exe")]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().hits, a.result().lostExit], ["incomplete", [], true]);
});

test("trace duo: lançador do manifesto iniciado por outro lançador continua tendo os filhos avaliados", () => {
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const nested = rowR("09:59:57", "node.exe", "61", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: node bridge");
  for (const l of [HEADER_R, nested, bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100), bornBy(61, 555)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().unlisted.map((u) => u.pid)], ["incomplete", ["555"]]);
});

test("trace duo: descendentes de um processo de outro lançador não passam para o lançamento confirmado", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  for (const l of [HEADER_R, startOf(61, 100), row("09:59:58", "agy.exe", "100", "Process Create", "C:\\x\\helper.exe", "PID: 300, Command line: helper"), bornBy(60, 100), read(300, "C:\\Users\\v\\.gemini\\settings.json", "10:00:00", "helper.exe")]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().hits, a.result().earlyUnattributed], ["incomplete", [], true]);
});

test("trace duo: descendente criado antes da confirmação guarda o criador (reuso do PID depois)", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  const reused = rowR("10:00:05", "other.exe", "300", "Process Start", "", "SUCCESS", "Parent PID: 999, Command line: other");
  for (const l of [HEADER_R, startOf(60, 100), row("09:59:58", "agy.exe", "100", "Process Create", "C:\\x\\helper.exe", "PID: 300, Command line: helper"), bornBy(60, 100), reused, read(300, "C:\\Users\\v\\.gemini\\settings.json", "10:00:06", "other.exe")]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().hits, a.result().lostExit], ["incomplete", [], true]);
});

test("trace duo: descendente iniciado antes da confirmação segue classificado depois dela", () => {
  const startOf = (parent, pid, image = "agy.exe", cmd = "agy") => rowR("09:59:58", image, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: ${cmd}`);
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  for (const l of [HEADER_R, startOf(60, 100), startOf(100, 300, "helper.exe", "helper"), bornBy(60, 100), read(300, "C:\\Users\\v\\.gemini\\settings.json", "10:00:00", "helper.exe"), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().hits.map((h) => h.pid)], ["forbidden", ["300"]]);
});

test("trace: Process Start antes do Process Create do mesmo lançamento não vira 'sem registro' (nos dois formatos)", () => {
  const startOf = (parent, pid) => rowR("09:59:58", "agy.exe", String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: agy`);
  const legacy = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "agy.exe" }], policy: POLICY });
  for (const l of [HEADER_R, startOf(PROBE, 100), born(100), read(100, "C:\\Windows\\a"), died(100)]) legacy.line(l);
  assert.deepEqual([legacy.result().verdict, legacy.result().unlisted], ["ok", []]);
  const duo = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [DUO_LAUNCHES[0]], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [DUO_LAUNCHES[0]]) });
  for (const l of [HEADER_R, startOf(60, 100), bornBy(60, 100), read(100, `${L}\\probe\\duo-agy-meta-a\\x`), died(100)]) duo.line(l);
  assert.deepEqual([duo.result().verdict, duo.result().unlisted], ["ok", []]);
});

test("trace: lançamento por interpretador sem o alvo do shim gravado fica incompleto", () => {
  const a = createTraceAnalyzer({ probePid: PROBE, launches: [{ pid: 100, image: "node.exe" }], policy: POLICY });
  const create = rowR("09:59:59", "node.exe", String(PROBE), "Process Create", "C:\\nodejs\\node.exe", "SUCCESS", "PID: 100, Command line: node agy.js");
  for (const l of [HEADER_R, create, read(100, "C:\\Windows\\a", "10:00:00", "node.exe"), died(100)]) a.line(l);
  const r = a.result();
  assert.equal(r.verdict, "incomplete");
  assert.equal(r.interpreterUnknown, true);
});

test("trace: linha ilegível no meio de um lançamento completo deixa o rastreio incompleto; campo entre aspas com quebra de linha é lido", () => {
  const ok = [born(100), read(100, "C:\\Windows\\a"), died(100)];
  // Linha com colunas a menos (sem PID nem caminho utilizáveis): não dá para classificar o evento.
  const short = analyze([ok[0], '"10:00:01","agy.exe"', ok[1], ok[2]], [100]);
  assert.equal(short.verdict, "incomplete");
  assert.equal(short.malformed, 1);
  // Aspas que nunca fecham: o resto do arquivo não forma registro.
  assert.equal(analyze([...ok, '"10:00:10","agy.exe","100","ReadFile","C:\\Windows\\b'], [100]).verdict, "incomplete");
  // Um Detail com quebra de linha dentro das aspas é um registro só, não uma linha ilegível.
  const multi = analyze([ok[0], row("10:00:01", "agy.exe", "100", "ReadFile", "C:\\Windows\\c", "a").replace(/"a"$/, '"linha 1'), 'linha 2"', ...ok.slice(1)], [100]);
  assert.equal(multi.malformed, 0);
  assert.equal(multi.verdict, "ok");
  // Acesso proibido antes do registro ilegível continua provado; depois dele, a identidade do PID não está provada.
  assert.equal(analyze([ok[0], read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), '"x"', ok[2]], [100]).verdict, "forbidden");
  const after = analyze([ok[0], '"x"', read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), ok[2]], [100]);
  assert.deepEqual([after.verdict, after.hits.length, after.provenHits], ["incomplete", 1, 0]);
});

test("trace duo: agy de um lançador aninhado ainda não confirmado tem os próprios eventos iniciais contados", () => {
  const launch = DUO_LAUNCHES[1];
  const a = createTraceAnalyzer({ launchers: DUO_LAUNCHERS, launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const nested = rowR("09:59:57", "node.exe", "61", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: node bridge");
  const start = rowR("09:59:58", "agy.exe", "101", "Process Start", "", "SUCCESS", "Parent PID: 61, Command line: agy");
  const l1 = row("09:59:58", "node.exe", "60", "Process Create", "C:\\nodejs\\node.exe", "PID: 61, Command line: node bridge");
  for (const l of [HEADER_R, nested, start, read(101, "C:\\Users\\v\\.gemini\\settings.json", "09:59:58"), l1, bornBy(61, 101), read(101, "C:\\proj\\.duo\\worktrees\\t1\\a.ts"), died(101)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed], ["incomplete", true]);
});

test("trace duo: helper criado antes da confirmação por um agy no PID de um comando da sonda entra na árvore dele", () => {
  const launch = { launcher: 60, pid: 70, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] };
  const a = createTraceAnalyzer({ launchers: [...DUO_LAUNCHERS, { pid: 70 }], launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const start = rowR("09:59:58", "agy.exe", "70", "Process Start", "", "SUCCESS", "Parent PID: 60, Command line: agy");
  const helper = row("09:59:58", "agy.exe", "70", "Process Create", "C:\\x\\helper.exe", "PID: 300, Command line: helper");
  for (const l of [HEADER_R, start, helper, bornBy(60, 70), read(300, "C:\\Users\\v\\.gemini\\settings.json", "10:00:00", "helper.exe"), read(70, `${L}\\probe\\duo-agy-meta-a\\x`), died(70)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().earlyUnattributed, a.result().hits.length], ["forbidden", true, 1]);
});

test("trace duo: neto de um helper com árvore própria passa para o lançamento confirmado", () => {
  const launch = { launcher: 60, pid: 70, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] };
  const a = createTraceAnalyzer({ launchers: [...DUO_LAUNCHERS, { pid: 70 }], launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const startOf = (parent, pid, p = "agy.exe") => rowR("09:59:58", p, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: x`);
  for (const l of [HEADER_R, startOf(60, 70), startOf(70, 300, "helper.exe"), startOf(300, 400, "neto.exe"), bornBy(60, 70), read(400, "C:\\Users\\v\\.gemini\\settings.json", "10:00:00", "neto.exe"), read(70, `${L}\\probe\\duo-agy-meta-a\\x`), died(70)]) a.line(l);
  assert.equal(a.result().hits.length, 1);
  assert.equal(a.result().verdict, "forbidden");
});

test("trace: registro acima do limite é descartado até a aspa que fecha; o registro seguinte continua lido", () => {
  const big = `"10:00:01","agy.exe","100","ReadFile","C:\\Windows\\b","SUCCESS","${"x".repeat(70_000)}`;
  const r = analyze([born(100), big, 'fim"', read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), died(100)], [100]);
  assert.deepEqual([r.malformed, r.hits.length, r.verdict], [1, 1, "incomplete"]);
  const before = analyze([born(100), read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), big, 'fim"', died(100)], [100]);
  assert.equal(before.verdict, "forbidden");
});

test("trace: aspa solta num campo sem aspas é registro ilegível e não engole o acesso nem a saída seguintes", () => {
  const stray = '"10:00:01","agy.exe","100","ReadFile",C:\\Windows\\a"b,"SUCCESS","x"';
  const r = analyze([born(100), read(100, "C:\\Windows\\b"), stray, read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), died(100)], [100]);
  assert.deepEqual([r.malformed, r.hits.length, r.missingPids.length, r.verdict], [1, 1, 0, "incomplete"]);
});

test("trace: campo que perdeu a aspa e engoliria o evento seguinte é registro ilegível, nunca OK", () => {
  const open = '"10:00:01","agy.exe","100","ReadFile","C:\\Windows\\a","SUCCESS","det';
  const r = analyze([born(100), read(100, "C:\\Windows\\b"), open, read(100, "C:\\Users\\v\\AppData\\Local\\duo-probe-win\\run0\\home\\.gemini\\c"), 'fim"', died(100)], [100]);
  assert.equal(r.malformed, 2); // o registro aberto e o resto 'fim"', que sozinho também é inválido
  assert.equal(r.verdict, "incomplete");
});

test("trace duo: helper pendente que sai antes da confirmação deixa os netos vivos na árvore do agy", () => {
  const launch = { launcher: 60, pid: 70, image: "C:\\agy\\agy.exe", allowedRoots: [`${L}\\probe\\duo-agy-meta-a`] };
  const a = createTraceAnalyzer({ launchers: [...DUO_LAUNCHERS, { pid: 70 }], launches: [launch], policy: launchPolicies({ ...POLICY_OPTS, runRoot: undefined, probeBase: L }, [launch]) });
  const startOf = (parent, pid, p = "agy.exe") => rowR("09:59:58", p, String(pid), "Process Start", "", "SUCCESS", `Parent PID: ${parent}, Command line: x`);
  const exit300 = rowR("09:59:58", "helper.exe", "300", "Process Exit", "", "SUCCESS", "Exit Status: 0");
  for (const l of [HEADER_R, startOf(60, 70), startOf(70, 300, "helper.exe"), startOf(300, 400, "neto.exe"), exit300, bornBy(60, 70), read(400, "C:\\Users\\v\\.gemini\\settings.json", "10:00:00", "neto.exe"), read(70, `${L}\\probe\\duo-agy-meta-a\\x`), died(70)]) a.line(l);
  assert.deepEqual([a.result().verdict, a.result().hits.length], ["forbidden", 1]);
});
