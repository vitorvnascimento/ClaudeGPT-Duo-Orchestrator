# v0.6.3

### English

- `duo update --apply` reports success only when the new version is actually in place (npm can exit 0 without changing anything, for example with `dry-run=true` in `.npmrc`).
- `duo update` refuses positional arguments, so `duo update --apply false` no longer installs.
- When the running copy is not a global npm install (clone, `npm link` or project dependency), the message explains how to update that copy and labels the printed `npm install -g` as a separate global copy.
- From 0.6.2 on, Windows updates itself: `duo update --apply`. On 0.6.1 or older, once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.

### Português

- O `duo update --apply` só declara sucesso quando a versão nova está de fato instalada (o npm pode sair com 0 sem mudar nada, por exemplo com `dry-run=true` no `.npmrc`).
- O `duo update` recusa argumentos posicionais, então `duo update --apply false` não instala mais.
- Quando a cópia em uso não é uma instalação global do npm (clone, `npm link` ou dependência de projeto), a mensagem explica como atualizar essa cópia e rotula o `npm install -g` mostrado como cópia global separada.
- A partir da 0.6.2, o Windows se atualiza sozinho: `duo update --apply`. Na 0.6.1 ou anterior, uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.
