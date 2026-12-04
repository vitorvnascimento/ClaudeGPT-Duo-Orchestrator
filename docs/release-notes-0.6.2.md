# v0.6.2

### English

- `duo update --apply` now installs on Windows (it used to only print the instructions again). The duo runs the `npm-cli.js` that ships with its own Node, without a shell, with `--ignore-scripts` and a minimal environment; when that file is missing, the message gives the `npm install -g` command to run. The install targets the npm prefix of the running installation (`--prefix`); from a clone, `npm link` or a project dependency, the duo prints the command and `--apply` exits with an error.
- Windows users on 0.6.1 or older update once by hand: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.2/duo-orchestrator-0.6.2.tgz`. From 0.6.2 on, `duo update --apply` works.
- Everything else is as in [v0.6.1](https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/tag/v0.6.1) (Gemini executor on Windows).

### Português

- O `duo update --apply` agora instala no Windows (antes só repetia as instruções). O duo roda o `npm-cli.js` que acompanha o próprio Node, sem shell, com `--ignore-scripts` e ambiente mínimo; quando esse arquivo não existe, a mensagem dá o comando `npm install -g` a rodar. A instalação vai para o prefixo do npm da instalação em uso (`--prefix`); de um clone, `npm link` ou dependência de projeto, o duo mostra o comando e o `--apply` sai com erro.
- Quem está no Windows com a 0.6.1 ou anterior atualiza uma vez à mão: `npm install -g --ignore-scripts https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/download/v0.6.2/duo-orchestrator-0.6.2.tgz`. A partir da 0.6.2, o `duo update --apply` funciona.
- O resto é como na [v0.6.1](https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/tag/v0.6.1) (executor Gemini no Windows).
