// Filho de teste da bateria (cenários H-hook-*) no lugar da decisão do gate do duo.
// O supervisor do gate chama o filho com [allowlist, log]: tira a allowlist para que a sonda grave no log (argv[2]).
process.argv.splice(2, 1);
await import("../../fixtures/agy/probe-win/hooks/timeout.mjs");
