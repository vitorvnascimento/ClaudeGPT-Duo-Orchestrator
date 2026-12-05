# v0.6.4

### English

- On Windows, the Claude executor could not write anything: the duo passed path rules as `Write(//C:/Users/...)`, but Claude Code matches Windows paths in POSIX form (`/c/Users/...`), so the allow rules never matched and `dontAsk` mode denied every write. The deny rules for protected paths (`.env`, `.git`, `.duo`) had the same format, so they did not match on Windows either. Both now use `//c/...` (drive letter in lowercase, no colon); macOS and Linux rules are unchanged.
- Release gate (2026-12-05, `f37653d`): macOS offline suite 1442 tests, 0 fail; Windows `npm test` 0 fail (1219 pass, 168 skipped; skipped tests were not exercised there); real delegation Codex -> Claude on Windows with the clone at `a612e8f` and `f37653d`: `succeeded`, `mult.js` created and checked with node; the rules in the invocation use `//c/...`. Claude -> Codex and Claude -> Gemini had already passed on Windows with 0.6.3.
- From 0.6.2 on, Windows updates itself: `duo update --apply`. On 0.6.1 or older, once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.4/duo-orchestrator-0.6.4.tgz`.

### Português

- No Windows, o executor Claude não conseguia gravar nada: o duo passava as regras de caminho como `Write(//C:/Users/...)`, mas o Claude Code compara caminhos do Windows na forma POSIX (`/c/Users/...`), então as regras de permissão nunca batiam e o modo `dontAsk` negava toda gravação. As regras de bloqueio dos caminhos protegidos (`.env`, `.git`, `.duo`) tinham o mesmo formato, então também não valiam no Windows. As duas agora usam `//c/...` (letra do drive minúscula, sem dois-pontos); as regras no macOS e no Linux não mudam.
- Gate de release (05/12/2026, `f37653d`): suíte offline do macOS com 1442 testes, 0 falhas; `npm test` no Windows com 0 falhas (1219 aprovados, 168 pulados; os pulados não rodaram lá); delegação real Codex -> Claude no Windows com o clone em `a612e8f` e `f37653d`: `succeeded`, `mult.js` criado e conferido com node; as regras na invocação usam `//c/...`. Claude -> Codex e Claude -> Gemini já tinham passado no Windows com a 0.6.3.
- A partir da 0.6.2, o Windows se atualiza sozinho: `duo update --apply`. Na 0.6.1 ou anterior, uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.4/duo-orchestrator-0.6.4.tgz`.
