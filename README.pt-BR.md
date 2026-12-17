<p align="center">
  <a href="README.md"><img src="docs/assets/lang-en.svg" alt="English" height="40"></a>
  <a href="README.pt-BR.md"><img src="docs/assets/lang-pt.svg" alt="Português" height="40"></a>
  <a href="README.es.md"><img src="docs/assets/lang-es.svg" alt="Español" height="40"></a>
</p>

<p align="center">
  <img src="docs/assets/hero.svg" alt="Duo Orchestrator: Claude Code, Codex e Gemini por uma ponte que confere tudo" width="100%">
</p>

# Duo Orchestrator by Fusic

**Um orquestrador multiagente local e open source para Claude Code, Codex e Gemini.**

Claude Code, Codex e Gemini trabalham na mesma tarefa, e cada parte vai para o modelo que faz melhor. Tudo roda no seu computador, pelas CLIs oficiais e pelas assinaturas que você já tem.

| Última versão | Licença | Roda em | Dependências em execução |
| --- | --- | --- | --- |
| [v0.7.2](https://github.com/vitorvnascimento/duo-orchestrator/releases/tag/v0.7.2) | [MIT](LICENSE) | macOS e Windows (Linux não testado) | nenhuma |

## O que ele faz

Você continua conversando com o Claude Code ou o Codex como sempre. Esse agente é o **cérebro**. Quando a tarefa tem partes que combinam com modelos diferentes (código, uma revisão, uma ilustração), o cérebro manda cada parte para o melhor modelo das suas contas. O `duo`, a ponte, roda a CLI oficial desse modelo e confere o resultado antes de o cérebro ver.

<p align="center"><img src="docs/assets/flow-pt.svg" alt="Como uma tarefa anda: você pede, o duo escolhe o melhor modelo, o executor trabalha isolado, o duo confere o resultado" width="100%"></p>

```text
Você: "/duo-delegate crie a página inicial e uma ilustração de robô em assets/robo.png"

Claude (Opus 5.5, cérebro)  ── escreve o HTML/CSS
          │
          └─ duo delegate ──▶ Codex (GPT-6-Astra) ── gera assets/robo.png
                               │
                               └─ o duo confere: só assets/ mudou, PNG válido de 1254×1254,
                                  modelo que rodou de fato: gpt-6-astra (pelo log do próprio Codex)
```

## O que vem incluído

| Parte | O que é |
| --- | --- |
| Comando `duo` | A ponte. Delega, confere, relata e integra. Escrito em TypeScript e compilado para Node.js puro. |
| Skill `duo-delegate` | Instruções para o Claude Code (`/duo-delegate`) e o Codex (`$duo-delegate`). O `duo init` coloca em cada projeto. |
| Roteador de modelos | O `duo recommend` escolhe executor e modelo pelo histórico verificado do seu projeto. Nenhuma IA participa dessa escolha. |
| Executores em paralelo | Até 4 ao mesmo tempo por padrão, cada um na sua própria worktree do Git. |
| Executor Gemini | Opcional e desligado por padrão. Usa a CLI do Antigravity (`agy`) com a sua assinatura Google AI Pro e consegue criar imagens. |
| Relatórios | `duo status` e `duo report` mostram o que rodou, tempo e tokens. O `duo report --json` mostra também o modelo que rodou de fato (`model.reported`), quando a CLI informa. |
| Formatos de pedido | Schemas JSON em [`schemas/`](schemas/). |

## É seguro usar?

**Resposta curta:** ele roda só no seu computador, usa só os seus próprios logins e confere cada mudança antes de você aceitar. Não precisa de chave de API e não tem servidor próprio. Os seus pedidos vão só para os fornecedores que você já usa (Anthropic, OpenAI e, se você ligar, Google), pelas CLIs deles.

<p align="center"><img src="docs/assets/safety-pt.svg" alt="Camadas por onde toda delegação passa: seu login, escopo, sem shell, isolamento, verificação, logs limpos" width="100%"></p>

**O que o duo faz**

- Chama só as CLIs oficiais `claude` e `codex`, e o `agy` se você ligar o Gemini. Não reaproveita tokens nem chama endpoints privados.
- Remove variáveis de chave de API e de gateway antes de iniciar um executor. Uma CLI configurada para cobrar por API é bloqueada (perfil `subscription-only`).
- Bloqueia a delegação para uma conta até você confirmar no `.duo/config.json` que o uso extra ou os créditos estão desligados ou são aceitáveis para você. Essa opção começa como `false`.
- Recusa caminhos fora do projeto, `..`, links simbólicos e arquivos protegidos como `.env`, chaves, `.git` e `.duo`.
- Inicia cada executor sem shell. O pedido entra pela entrada padrão, com argumentos fixos, tempo limite e limite de saída.
- Confere o que mudou de verdade (pelo hash dos arquivos) e compara com o que o modelo disse. Só roda um comando de teste quando o pedido inclui esse comando e ele está na sua lista `acceptance.allowedCommands`. Cada item vale como prefixo: `["npm","test"]` também libera `npm test -- --watch`, então liste só comandos em que você confia com qualquer argumento extra. Um "pronto" com teste falhando vira `failed`.
- Faz revisões em modo somente leitura.
- Guarda os registros na pasta `.duo/` do seu projeto, que o Git ignora. Segredos são ocultados e o raciocínio do modelo é removido antes de gravar.

**O que o duo nunca faz**

- Nunca envia o seu código, pedidos ou registros para um servidor próprio. Não existe servidor do duo.
- Nunca roda `git reset --hard`, `git clean` ou `git stash`, e nunca desfaz o seu trabalho. O `duo apply` só integra um patch se os seus arquivos não mudaram nesse meio-tempo.
- Nunca instala nada sozinho. A checagem de versão é anônima (sem token, login ou e-mail), roda no máximo uma vez por dia e só mostra um aviso. Desligue com `DUO_NO_UPDATE_CHECK=1`.
- Nunca troca para uma API paga nem compra créditos quando a cota acaba.

**Limites que avisamos antes**

- Por padrão, as tarefas do Claude e do Codex rodam no próprio checkout, contidas pela sandbox do Codex ou pelas regras de permissão do Claude. Peça `isolation: worktree` para ter uma worktree separada do Git; o Gemini e o computer use sempre usam uma.
- O executor Codex consegue ler qualquer arquivo que o seu usuário lê. A sandbox dele limita escrita e rede, não leitura.
- Algumas barreiras são cooperativas (a trava, o `DUO_DEPTH`, as listas de comandos negados). As que o sistema impõe são a sandbox do Codex, o modo de permissão do Claude e a conferência do próprio duo depois.
- A ocultação de segredos funciona por padrão de texto. Um segredo num formato desconhecido pode passar.
- O executor Claude carrega as suas configurações de usuário, então um hook pessoal que bloqueia escrita faz a delegação falhar. O executor Codex desliga os seus hooks e plugins por padrão, e o Gemini roda com um perfil privado.

**Confira você mesmo**

- O código está em [`src/`](src/). O [`package.json`](package.json) não tem dependências em execução, só `typescript` e `@types/node` para desenvolvimento.
- `npm test` roda a suíte de testes offline. Não chama nenhum modelo.
- `duo doctor` mostra versões, forma de login e conflitos sem chamar nenhum modelo.
- Política de segurança e relato privado de vulnerabilidades: [SECURITY.md](SECURITY.md).

## Requisitos

| Item | Como conseguir |
| --- | --- |
| Node.js 22.12 ou mais novo, e Git | [nodejs.org](https://nodejs.org) (ou `brew install node`) |
| CLI do Claude Code 2.1.280 ou mais nova, com plano Pro ou Max | `npm install -g @anthropic-ai/claude-code`, depois `claude` e `/login` |
| CLI do Codex com conta ChatGPT Plus ou Pro | `npm install -g @openai/codex`, depois `codex login` |
| Opcional: CLI do Antigravity (`agy` 1.5.30 a 1.5.32; a 1.5.32 por enquanto só no macOS) | Só para o executor Gemini. Detalhes no [guia completo](docs/guide.md#executor-gemini-opcional). |

As extensões do VS Code não colocam as CLIs no PATH, então instale as CLIs mesmo se já usa as extensões. Confira com `claude --version` e `codex --version`. Uma conta basta para começar, mas o duo foi feito para juntar as duas.

## Instalação

**Opção 1: clonar e linkar** (recomendada, fácil de atualizar)

```bash
git clone https://github.com/vitorvnascimento/duo-orchestrator.git duo-orchestrator
cd duo-orchestrator
npm ci
npm run build
npm link
duo --version
```

Para atualizar, rode de novo `git pull`, `npm ci`, `npm run build` e `npm link` nessa pasta.

**Opção 2: pacote da release** (sem compilar)

```bash
npm install -g https://github.com/vitorvnascimento/duo-orchestrator/releases/download/v0.7.2/duo-orchestrator-0.7.2.tgz
duo --version
```

Nesta opção, `duo update --apply` instala as versões novas. Para remover: `npm uninstall -g duo-orchestrator`.

## Primeiro uso

Os passos são em ordem, dentro de um projeto que seja repositório Git.

1. Ligue o duo no projeto. O primeiro comando só mostra o que seria criado.

   ```bash
   cd ~/meu-projeto
   duo init
   duo init --apply
   ```

2. Abra o `.duo/config.json`. Liste em `acceptance.allowedCommands` os comandos de teste que o duo pode rodar, por exemplo `[["npm","test"]]`. Depois confira o uso extra nas configurações do claude.ai e do ChatGPT e marque `billing.acknowledgeUnverifiableExtraUsage` como `true` para cada conta que pode receber trabalho.

3. Confira se está tudo pronto. Nenhum dos dois comandos gasta cota.

   ```bash
   duo doctor
   duo models
   ```

4. Peça o trabalho. No Claude Code digite `/duo-delegate` seguido da tarefa. No Codex digite `$duo-delegate`. Aprove o comando `duo delegate` quando o cérebro pedir.

## Comandos

| Comando | O que faz |
| --- | --- |
| `duo doctor` | Confere versões, forma de login e conflitos, sem chamar modelo. |
| `duo init --apply` | Coloca a config e as skills num projeto, com prévia e backup. |
| `duo models` | Lista os modelos das suas contas conectadas. |
| `duo recommend --kind review` | Sugere executor, modelo e esforço para um tipo de tarefa, pelas evidências do projeto. |
| `duo delegate --request <arquivo>` | Roda uma delegação e imprime o resultado conferido em JSON. |
| `duo status` / `duo report` | Mostra tarefas, tempo e tokens. Use `duo report --json` para ver o modelo que rodou de fato (`model.reported`), quando a CLI informa. |
| `duo apply --task-id <id>` | Integra o patch de uma tarefa feita em worktree. |
| `duo cancel --run-id <id>` | Para uma execução e os processos dela. |
| `duo handoff --to <cliente>` | Escreve uma nota de passagem para trocar de cérebro. |
| `duo update` | Procura versão nova. `--apply` instala. |

## Testado

A v0.7.2 foi testada no macOS em 17/12/2026 com Claude Code 2.1.351, Codex CLI 0.178.0 e `agy` 1.5.32.

- macOS: 1537 testes offline com 0 falhas, 17 de 17 delegações reais de ponta a ponta, 23 de 23 checagens do Gemini em 16/12 (uma nova rodada em 17/12 deu 20 de 23: cota de imagem esgotada, uma sonda de navegador que o modelo não tentou e uma checagem de isolamento do perfil que viu outro app rodando o `agy` no perfil real; essa última causa é provável, mas não confirmada) e qualidade 100/100.
- Windows: não foi testado de novo para a 0.7.2. Continua no `agy` 1.5.31, testado pela última vez na v0.7.1 (testes offline com 0 falhas, delegações reais nas três direções, 35 de 36 checagens do Gemini).

As evidências estão em [docs/evidencias/](docs/evidencias/) e o histórico no [CHANGELOG.md](CHANGELOG.md).

## Saiba mais

- [Guia completo](docs/guide.md): seleção adaptativa de modelo, cotas, executores em paralelo, computer use, Gemini, notas de Windows e todas as limitações conhecidas (em inglês e português).
- [docs/autenticacao.md](docs/autenticacao.md): logins oficiais, perfil somente assinatura e uso extra.
- [docs/compatibilidade.md](docs/compatibilidade.md): versões das CLIs observadas.
- [SECURITY.md](SECURITY.md): modelo de segurança e como relatar um problema.

## Licença

[MIT](LICENSE). Só o mantenedor publica releases; o repositório é público para leitura e uso.
