// Hook de teste da bateria (cenários H-hook-*) no lugar do gate do duo. O duo chama o hook com [script, allowlist, log, prazo];
// os hooks da sonda (probe-win) gravam no argv[2]: tira a allowlist para que gravem no log do gate desta tentativa.
// macOS: o duo passa o log por DUO_GATE_LOG (sem argumentos); a sonda grava no argv[2].
if (process.argv.length > 2) process.argv.splice(2, 1); else if (process.env.DUO_GATE_LOG) process.argv.push(process.env.DUO_GATE_LOG);
await import("../../fixtures/agy/probe-win/hooks/garbage.mjs");
