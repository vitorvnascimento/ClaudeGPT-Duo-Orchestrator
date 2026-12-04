# v0.6.3

### English

- `duo update --apply` reports success only when the new version is actually in place (npm can exit 0 without changing anything, for example with `dry-run=true` in `.npmrc`), and only when the global `duo` launcher of the same prefix still points to it.
- `duo update` refuses positional arguments, so `duo update --apply false` no longer installs.
- When the running copy is not a global npm install (clone, `npm link` or project dependency), or its global launcher cannot be confirmed, the message explains how to update that copy and warns that the printed `npm install -g` replaces any global duo or link already in the npm prefix.
- Release gate (2026-12-04, `c04d10d`): macOS offline suite 1441 tests, 0 fail; Windows `npm test` 0 fail (1218 pass, 168 skipped; skipped tests were not exercised there) and `duo update --apply false` refused; the non-global copy message and its exit codes (0 check, 1 `--apply`) checked from a macOS clone.
- From 0.6.2 on, Windows updates itself: `duo update --apply`. On 0.6.1 or older, once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.

### Português

- O `duo update --apply` só declara sucesso quando a versão nova está de fato instalada (o npm pode sair com 0 sem mudar nada, por exemplo com `dry-run=true` no `.npmrc`), e só quando o lançador `duo` global do mesmo prefixo ainda aponta para ela.
- O `duo update` recusa argumentos posicionais, então `duo update --apply false` não instala mais.
- Quando a cópia em uso não é uma instalação global do npm (clone, `npm link` ou dependência de projeto), ou o lançador global dela não pode ser confirmado, a mensagem explica como atualizar essa cópia e avisa que o `npm install -g` mostrado substitui o duo global ou o link que já estiver no prefixo do npm.
- Gate de release (04/12/2026, `c04d10d`): suíte offline do macOS com 1441 testes, 0 falhas; `npm test` no Windows com 0 falhas (1218 aprovados, 168 pulados; os pulados não rodaram lá) e `duo update --apply false` recusado; a mensagem de cópia não global e os códigos de saída (0 na consulta, 1 com `--apply`) conferidos num clone no macOS.
- A partir da 0.6.2, o Windows se atualiza sozinho: `duo update --apply`. Na 0.6.1 ou anterior, uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.3/duo-orchestrator-0.6.3.tgz`.
