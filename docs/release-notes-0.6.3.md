# v0.6.3

### English

- `duo update --apply` reports success only when the new version is actually in place (npm can exit 0 without changing anything, for example with `dry-run=true` in `.npmrc`), and only when the global `duo` launcher of the same prefix still points to it.
- `duo update` refuses positional arguments, so `duo update --apply false` no longer installs.
- When the running copy is not a global npm install (clone, `npm link` or project dependency), or its global launcher cannot be confirmed, the message explains how to update that copy and warns that the printed `npm install -g` replaces any global duo or link already in the npm prefix.
- From 0.6.2 on, Windows updates itself: `duo update --apply`. On 0.6.1 or older, once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.

### Português

- O `duo update --apply` só declara sucesso quando a versão nova está de fato instalada (o npm pode sair com 0 sem mudar nada, por exemplo com `dry-run=true` no `.npmrc`), e só quando o lançador `duo` global do mesmo prefixo ainda aponta para ela.
- O `duo update` recusa argumentos posicionais, então `duo update --apply false` não instala mais.
- Quando a cópia em uso não é uma instalação global do npm (clone, `npm link` ou dependência de projeto), ou o lançador global dela não pode ser confirmado, a mensagem explica como atualizar essa cópia e avisa que o `npm install -g` mostrado substitui o duo global ou o link que já estiver no prefixo do npm.
- A partir da 0.6.2, o Windows se atualiza sozinho: `duo update --apply`. Na 0.6.1 ou anterior, uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.
