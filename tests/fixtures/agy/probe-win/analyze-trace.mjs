#!/usr/bin/env node
// Lê o CSV do Process Monitor (captura sem filtro de processo) e confere o F5 do design: nenhum processo da árvore
// do agy (os lançamentos que a sonda registrou e os filhos deles) acessa o perfil real fora das pastas permitidas.
// Saída: 0 limpo, 1 acesso proibido, 2 rastreio incompleto ou uso errado. Caminhos impressos passam por redact().
// Uso: node analyze-trace.mjs <procmon.csv> <results.json> [--msix <pacote>] [--package-root <pasta>]
// --msix: o pacote (ex.: Claude_pzs8sxrjxfjjc) cujo cache é o perfil lógico desta captura. --package-root: o pacote do
// duo que o hook do gate executa, para trace.json antigo que não o grava.
// Dois formatos: o results.json da sonda da Fase 0 (probePid + root) e o trace.json da bateria do duo (cada lançamento com
// o seu lançador { pid, image } e as suas pastas permitidas; stateRoot = a raiz do estado privado do duo).
import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { dirname, win32 } from "node:path";
import { createInterface } from "node:readline";
import { createTraceAnalyzer, launchPolicies, msixLogical, msixPackage, msixPolicy, redact, resolveAgy, tracePolicy } from "./lib.mjs";

let args;
try { args = parseArgs({ allowPositionals: true, options: { msix: { type: "string" }, "package-root": { type: "string" } } }); } catch (e) { console.error(e.message); process.exit(2); }
const [csvPath, resultsPath] = args.positionals;
if (!csvPath || !resultsPath) { console.error("uso: node analyze-trace.mjs <procmon.csv> <results.json> [--msix <pacote>] [--package-root <pasta>]"); process.exit(2); }
const res = JSON.parse(readFileSync(resultsPath, "utf8"));
const valid = (l) => Number.isInteger(l?.pid) && l.pid > 0 && typeof l?.image === "string";
const launches = (res.launches ?? []).filter(valid);
// Lançamento declarado sem PID ou executável (spawn que falhou) não tem cobertura: rebaixa um resultado limpo para
// incompleto, mas nunca esconde um acesso proibido comprovado nos outros lançamentos.
const invalid = (res.launches ?? []).map((l, i) => (valid(l) ? null : `#${i + 1}${typeof l?.label === "string" ? ` (${l.label})` : ""}`)).filter(Boolean);
if (!launches.length) { console.error("results.json sem PIDs e executáveis de lançamento do agy"); process.exit(2); }
const launchPids = launches.map((l) => l.pid);

// Política do F5 decidida só pelos caminhos do CSV (lib.tracePolicy). O results.json foi limpo por redact: a raiz
// desta execução volta a partir de %USERPROFILE%. O agy e o Node são localizados nesta máquina.
const home = win32.normalize(process.env.USERPROFILE || homedir());
const localAppData = win32.normalize(process.env.LOCALAPPDATA || win32.join(home, "AppData", "Local"));
const unredact = (p) => p.replace(/%USERPROFILE%/gi, () => home);
const appData = win32.normalize(process.env.APPDATA || win32.join(home, "AppData", "Roaming"));
const evidenceRoots = [{ root: home }];
if (args.values.msix !== undefined) {
  const pkg = args.values.msix;
  if (!pkg || pkg === "." || pkg === ".." || /[\\/:]/.test(pkg)) { console.log("INCOMPLETO: nome de pacote MSIX inválido"); process.exit(2); }
  const packages = win32.join(localAppData, "Packages");
  evidenceRoots.push({ root: win32.join(packages, pkg), scope: packages });
}
// Caminho físico do redirecionamento MSIX vira o lógico, nos eventos e nas pastas gravadas (a bateria grava realpath).
// Pasta gravada no cache de um pacote que não é o desta captura não pode ser comparada com eventos lógicos: incompleto.
const toLogical = (p) => {
  const pkg = msixPackage(p, localAppData);
  if (pkg && pkg.toLowerCase() !== String(args.values.msix ?? "").toLowerCase()) {
    console.log(`INCOMPLETO: pasta gravada no caminho físico do pacote MSIX ${pkg}; rode de novo com --msix ${pkg}`); process.exit(2);
  }
  return msixLogical(p, { localAppData, appData, pkg: args.values.msix });
};
const readable = (p) => typeof p === "string" && !/<token>|<email>/.test(p);
const duo = launches.some((l) => l.launcher);
const where = spawnSync("cmd.exe", ["/d", "/c", "where", "agy"], { encoding: "utf8", timeout: 15_000 });
const agy = resolveAgy(where.stdout ?? "", (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } });
const logical = (policy) => msixPolicy(policy, { localAppData, appData, pkg: args.values.msix });
const base = { home, appData, localAppData, agyPath: agy.path, nodeDir: dirname(process.execPath) };
let analyzer;
if (duo) {
  // Bateria do duo: todo lançamento com lançador e pastas legíveis; um lançador sem PID/executável é uso errado.
  if (!launches.every((l) => Number.isInteger(l.launcher?.pid) && typeof l.launcher?.image === "string" && Array.isArray(l.allowedRoots) && l.allowedRoots.length && l.allowedRoots.every(readable))) {
    console.error("trace.json com lançamento sem lançador ou sem pastas permitidas legíveis"); process.exit(2);
  }
  if (!readable(res.stateRoot)) { console.error("trace.json sem a raiz do estado privado do duo legível"); process.exit(2); }
  // O pacote do duo (o hook do gate é código dele, rodando como filho do agy) entra como as instalações do agy e do Node.
  const pkgRoot = readable(res.packageRoot) ? res.packageRoot : args.values["package-root"];
  if (pkgRoot) base.duoRoot = toLogical(unredact(pkgRoot));
  for (const l of launches) l.allowedRoots = l.allowedRoots.map((p) => toLogical(unredact(p)));
  // Pasta de lançamento falho no cache físico de outro pacote: não vira lógica, mas o caminho físico ainda casa com o
  // evento do Procmon; fica como está, em vez de encerrar a análise antes de ver um acesso proibido comprovado.
  const foreign = (res.launches ?? []).filter((l) => !valid(l) && Array.isArray(l?.allowedRoots)).flatMap((l) => l.allowedRoots.filter(readable))
    .map(unredact).map((p) => { const pkg = msixPackage(p, localAppData); return pkg && pkg.toLowerCase() !== String(args.values.msix ?? "").toLowerCase() ? p : msixLogical(p, { localAppData, appData, pkg: args.values.msix }); });
  // Os comandos da bateria também são lançadores: um agy criado por um deles sem linha no manifesto deixa incompleto.
  const commands = (res.commands ?? []).filter((c) => Number.isInteger(c?.pid) && c.pid > 0).map((c) => [c.pid, { pid: c.pid, image: null }]);
  const launchers = [...new Map([...commands, ...launches.map((l) => [l.launcher.pid, l.launcher])]).values()];
  analyzer = createTraceAnalyzer({ evidenceRoots, agyTargets: launches.map((l) => (readable(l.target) ? unredact(l.target) : null)), launchers, launches: launches.map((l) => ({ ...l, launcher: l.launcher.pid, target: readable(l.target) ? unredact(l.target) : null })), policy: logical(launchPolicies({ ...base, probeBase: toLogical(unredact(res.stateRoot)) }, launches, foreign)) });
} else {
  const runRoot = typeof res.root === "string" ? unredact(res.root) : null;
  if (!runRoot || !readable(runRoot)) { console.error("results.json sem a raiz privada da execução legível"); process.exit(2); }
  const probeBase = typeof res.rootBase === "string" ? unredact(res.rootBase) : win32.join(localAppData, "duo-probe-win");
  if (!Number.isInteger(res.probePid)) { console.error("results.json sem o PID da sonda"); process.exit(2); }
  analyzer = createTraceAnalyzer({ evidenceRoots, agyTargets: [res.f1?.script, res.f1?.path].map((p) => (readable(p) ? unredact(p) : null)), probePid: res.probePid, launches, policy: logical(tracePolicy({ ...base, runRoot: toLogical(runRoot), probeBase: toLogical(probeBase) })) });
}
const rl = createInterface({ input: createReadStream(csvPath, { encoding: "utf8" }), crlfDelay: Infinity });
// Cabeçalho ilegível ou falha de leitura no meio: o trecho já lido é o rastreio confiável. Só ele decide; sem acesso
// proibido comprovado nele, o resultado é incompleto (código 2), nunca o código 1.
let readError = null;
// Erro do sistema de arquivos sai só pelo código: a mensagem do Node traz o caminho, que pode ter o nome do perfil.
try { for await (const line of rl) analyzer.line(line); } catch (e) { readError = e.code ? { message: `erro de leitura ${e.code}` } : e; }
const r0 = analyzer.result();
if (readError && !r0.provenHits) { console.log(`INCOMPLETO: ${readError.message}; exporte o rastreio de novo`); process.exit(2); }
if (readError) console.log(`leitura do CSV interrompida (${readError.message}): só o trecho lido antes dela foi analisado`);
// Depois do primeiro registro ilegível nada é atribuído ao agy com segurança (o PID pode ter sido reaproveitado).
const after = r0.cut ? { lookups: r0.lookups.length - r0.cut.lookups, failed: r0.failed.length - r0.cut.failed, unknown: r0.unknown.length - r0.cut.unknown } : null;
const r = r0.cut ? { ...r0, lookups: r0.lookups.slice(0, r0.cut.lookups), failed: r0.failed.slice(0, r0.cut.failed), unknown: r0.unknown.slice(0, r0.cut.unknown) } : r0;
if (r.unseenRoots.length) {
  // A redação só conhece o perfil de quem analisa: sem confirmar o da captura, nenhum caminho é impresso.
  console.log(`eventos lidos: ${r0.rows}; lançamentos do agy: ${launchPids.length}; acessos em pasta proibida (não comprovados): ${r0.hits.length}; procuras sem sucesso: ${r0.lookups.length}`);
  if (after && after.lookups + after.failed + after.unknown) console.log(`eventos em pasta proibida depois de registro ilegível, não atribuídos ao agy: ${after.lookups} procura(s) sem sucesso, ${after.failed} falha(s), ${after.unknown} incerto(s)`);
  // Lançamento por interpretador sem o alvo do shim nunca é confirmado, então o perfil também não: o motivo é o alvo.
  if (r.malformed) console.log(`INCOMPLETO: ${r.malformed} registro(s) ilegível(is) no CSV antes de confirmar o perfil (colunas a mais ou a menos, ou aspas sem fechar); exporte o rastreio de novo`);
  else console.log(r.interpreterUnknown ? "INCOMPLETO: o agy foi lançado por um interpretador (cmd.exe, node.exe) sem o alvo do shim gravado na captura; rode a bateria de novo com esta versão" : "INCOMPLETO: eventos dos lançamentos do agy não confirmam o perfil ou o pacote MSIX informado; analise na conta da captura (e com o --msix certo)");
  process.exit(2);
}
const printHits = (hits) => {
  const groups = new Map();
  for (const h of hits) { const k = redact(`${h.process} ${h.op} ${h.path}`, home); groups.set(k, (groups.get(k) ?? 0) + 1); }
  for (const [k, n] of groups) console.log(`${n}x ${k}`);
};
// Só o prefixo comprovado é violação; os acessos depois de um registro ilegível ficam à parte, sem prova.
printHits(r.hits.slice(0, r.provenHits));
if (r.hits.length > r.provenHits) {
  console.log(`acessos em pasta proibida depois de registro ilegível (não comprovados): ${r.hits.length - r.provenHits}`);
  printHits(r.hits.slice(r.provenHits));
}
if (after && after.lookups + after.failed + after.unknown) console.log(`eventos em pasta proibida depois de registro ilegível, não atribuídos ao agy: ${after.lookups} procura(s) sem sucesso, ${after.failed} falha(s), ${after.unknown} incerto(s)`);
if (r.verdict === "forbidden" && r.malformed) console.log(`${r.malformed} registro(s) ilegível(is) no CSV; só os acessos anteriores ao primeiro contam como prova`);
console.log(`eventos lidos: ${r.rows}; lançamentos do agy: ${launchPids.length}`);
if (r.noResultColumn) console.log("o CSV não tem a coluna Result: sem ela não dá para saber se um acesso aconteceu");
if (r.unknown.length) console.log(`eventos em pasta proibida com resultado incerto (vazio, REPARSE ou desconhecido): ${r.unknown.length}`);
for (const u of r.unknown.slice(0, 20)) console.log(`  ${redact(`${u.process} ${u.op} ${u.path} [${u.result || "sem resultado"}]`, home)}`);
if (r.failed.length) console.log(`aberturas que falharam em pasta proibida (acesso negado etc.; não são acesso): ${r.failed.length}`);
const lookupNames = new Map();
for (const l of r.lookups) { const k = redact(l.path, home); lookupNames.set(k, (lookupNames.get(k) ?? 0) + 1); }
if (lookupNames.size) {
  console.log(`procuras sem sucesso (o agy tentou e não achou; não são acesso): ${r.lookups.length}`);
  for (const [k, n] of [...lookupNames].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log(`  ${n}x ${k}`);
}
const labelOf = (pid) => (res.launches ?? []).filter((l) => String(l.pid) === pid).map((l) => l.label).join(" / ");
for (const u of r.unlisted) console.log(`agy criado pelo lançador ${u.launcher} sem registro no manifesto: PID ${u.pid}`);
for (const m of r.missing) console.log(`sem cobertura completa: PID ${m.pid} (${labelOf(m.pid)}) criado=${m.created} eventosDeArquivo=${m.fs} saiu=${m.exited} filhosVivos=${m.liveDescendants}`);
if (r.verdict === "incomplete") {
  // Sem o alvo do shim, o lançamento por interpretador nem chega a ser confirmado: esse é o motivo, não a falta de cobertura.
  if (r.malformed) console.log(`INCOMPLETO: ${r.malformed} registro(s) ilegível(is) no CSV (colunas a mais ou a menos, ou aspas sem fechar); exporte o rastreio de novo`);
  else if (r.interpreterUnknown && !r.unlisted.length) console.log("INCOMPLETO: o agy foi lançado por um interpretador (cmd.exe, node.exe) sem o alvo do shim gravado na captura; rode a bateria de novo com esta versão");
  else if (r.childUnknown && !r.unlisted.length && !r.missing.length) console.log("INCOMPLETO: um processo da árvore do agy criou um filho sem PID legível no rastreio; capture de novo");
  else if (r.lostExit && !r.unlisted.length && !r.missing.length) console.log("INCOMPLETO: um PID acompanhado começou de novo sem a saída do processo anterior no rastreio (evento perdido); capture de novo");
  else if (r.earlyUnattributed && !r.unlisted.length && !r.missing.length && !r.interpreterUnknown) console.log("INCOMPLETO: houve eventos de um lançamento do agy antes do Process Create que o confirma; não dá para atribuí-los com segurança, capture de novo");
  else console.log(r.unlisted.length && !r.missing.length ? `INCOMPLETO: ${r.unlisted.length} agy criado(s) por um lançador sem registro no manifesto; rode a bateria de novo` : `INCOMPLETO: ${r.missing.length} lançamento(s) do agy sem criação, eventos de arquivo ou saída no rastreio; capture de novo do início ao fim`);
  process.exit(2);
}
if (r.verdict !== "forbidden" && invalid.length) {
  console.log(`INCOMPLETO: lançamento sem PID ou executável: ${invalid.join(", ")}`);
  process.exit(2);
}
console.log(r.verdict === "forbidden" ? `PROIBIDO: ${r.provenHits} acesso(s) da árvore do agy fora das pastas permitidas` : "OK: nenhum acesso bem-sucedido da árvore do agy a caminhos classificados como proibidos (config do agente e do agy, estado de outras cadeias); outros caminhos do perfil não entram no veredito");
process.exit(r.verdict === "forbidden" ? 1 : 0);
