# agy 1.5.32 no Windows — `208454a`

Windows 11 Home, clone em `develop` = `208454a`, node v24.22.1. Horários em UTC. Usuário do Windows trocado por `<user>`.

| CLI | Versão |
|---|---|
| agy | 1.5.32 (atualizado da 1.5.31 com `agy update`, saída 0, assinatura Authenticode válida) |
| Claude Code | 2.1.348 |
| codex-cli | 0.178.0 |

**Resultado: nenhuma falha e nenhum inconclusivo no agy 1.5.32.** F5 não executado. A bateria real com Claude não inicia no Windows (abaixo).

| Etapa | Saída | Tempo | Resultado |
|---|---|---|---|
| `npm ci` / `npm run build` | 0 / 0 | 10 s / 5 s | ok |
| `npm test` (16/12, 22:49Z–23:24Z) | 0 | 2090 s | `1..534`; tests 1482, suites 153, pass 1295, fail 0, cancelled 0, skipped 186, todo 1 |
| Sonda `schedule-wait.mjs` (17/12, 01:21Z) | 0 | 52 s | `waited: true`, 7 de 7 checagens |
| Bateria `gemini-e2e.mjs` (17/12, 01:22Z–01:45Z) | 3 | 1406 s | 35 pass, 0 fail, 0 inconclusive, 1 manual (F5), G2 n/a |
| Bateria `real-e2e.mjs` | 1 | — | não inicia no Windows; nenhum cenário rodou |

O `npm test` rodou antes da atualização, com o agy 1.5.31 instalado. Não foi repetido com a 1.5.32.

## Sonda de espera do schedule

`node tests/fixtures/agy/schedule-wait.mjs --model gemini-4-neon-medium`: disparo em 30.070 ms, callback e result depois, saída 0, um único evento de sistema entre a confirmação e o callback, 43.516 ms no total. Arquivo: `schedule-wait-win-agy-1.5.32.json`.

## Bateria do Gemini

`node tests/e2e/gemini-e2e.mjs --confirm-quota --image-ext jpg --model gemini-4-neon-medium --base <pasta nova em %TEMP%>`. Linha final: `35/36 pass`; `pendentes de passo manual: F5`. A saída 3 é o código do script para pendência manual. Detalhes em `gemini-results-win-agy-1.5.32.json`.

Com a sonda aprovada, `{ version: "1.5.32", platform: "win32" }` entrou no `SCHEDULE_WAIT_VERIFIED` só na cópia local; a mudança foi desfeita depois e não está nesta branch. P-schedule passou. Os seis cenários de imagem (I-image, I-subagent-ids, I-apply, I-deny-nonimage, I-deny-type, I-path-arg) passaram com alvo `.jpg`. O agy usou a conta da assinatura, sem chave de API.

## Bateria real com Claude (`real-e2e.mjs`)

Não roda no Windows: `installDuoShim` chama `/bin/zsh`, que não existe aqui, e o PATH é montado com `:`. O script quebra antes do primeiro cenário, sem gastar cota:

```
tests/e2e/real-e2e.mjs:59
TypeError: Cannot read properties of undefined (reading 'trim')
```

É limitação do script de teste, não falha do duo. Testado com `--only T1` e sem `--disable-all-claude-brain-hooks`; a quebra acontece antes de qualquer lançamento do Claude.

## Não executado

- F5: rodou sem captura do Process Monitor; segue não executado, por decisão do dono.
- As três direções reais neste commit (feitas depois; ver a seção seguinte).
- Claude Code 2.1.351: instalado depois; ver a seção seguinte.

## 17/12/2026: CLIs mais novas e Astra 6.3 (`208454a`)

Claude Code 2.1.351, codex-cli 0.178.0, agy 1.5.32 (`agy update`: já na última), node v24.22.1. A partir das 13:33Z, por pedido do dono, só `gpt-6.3-astra` com effort `high` no Codex, sem inferência do Claude. O effort `high` foi conferido no `turn_context` do rollout nas três sessões do Astra.

| Etapa | Saída | Tempo | Resultado |
|---|---|---|---|
| Claude→Codex (Claude Code 2.1.351) | 0 | 31 s | succeeded, `gpt-6.2-sol` |
| Codex→Claude (Claude Code 2.1.351) | 0 | 36 s | succeeded, `claude-opus-5-5` |
| Codex→Codex, executor Astra 6.3 high | 0 | 32 s | succeeded, `gpt-6.3-astra` |
| Codex→Gemini + `duo apply` | 0 | 50 s | succeeded, `gemini-4-neon-medium`; apply saída 0 |
| Cérebro Astra 6.3 high → imagem Gemini | 1 | 286 s | blocked: cota de imagem (HTTP 429) |
| Bateria do Gemini, 30 cenários sem imagem | 0 | 1147 s | 29 pass, 0 fail, 0 inconclusive; G2 n/a; G9 com Astra 6.3 high |
| `npm test` | 0 | 1683 s | `1..534`; tests 1482, suites 153, pass 1295, fail 0, cancelled 0, skipped 186, todo 1 |

- Em Codex→Codex e Codex→Gemini, o lado "Codex cérebro" é só o campo `brain` do pedido; quem chamou o `duo delegate` foi o script. Na linha do cérebro Astra houve um Codex real.
- O duo do `208454a` recusa o agy 1.5.32 no win32. Codex→Codex, Codex→Gemini e o cérebro Astra rodaram numa cópia do build com `{ version: "1.5.32", platform: "win32" }` acrescentado a `GEMINI_VERIFIED` e `GEMINI_IMAGE_VERIFIED`, fora do repositório.
- Na bateria, duas linhas mudaram só na cópia local e foram desfeitas: a 1.5.32/win32 no `SCHEDULE_WAIT_VERIFIED` e o modelo e effort do G9.
- Uma rodada anterior do `npm test`, no mesmo dia, foi descartada: o PC foi desligado às 12:14Z, no meio dela, e os processos caíram com `0xC000026B` (sessão do Windows encerrando).

Linha decisiva do cérebro Astra: `generate_image returned RESOURCE_EXHAUSTED (HTTP 429: You have exhausted your capacity on this model. Your quota will reset after 3h30m19s.)`. É cota, não falha do duo.

### Achado: Codex como cérebro no Windows e `CODEX_SANDBOX_NETWORK_DISABLED`

Com o codex-cli 0.178.0 em `codex exec --approve-for-me`, o comando aprovado para rodar fora do sandbox rodou como o usuário real (`whoami` = `<user>`) e com rede (HTTP 204), mas ainda com `CODEX_SANDBOX_NETWORK_DISABLED=1` no ambiente. O `duo delegate` usa essa variável para concluir que está no sandbox e recusou:

```
duo delegate está rodando dentro do sandbox do Codex, onde o executor não inicia (rede, login e ~/.codex ficam indisponíveis). Peça aprovação para executar este comando fora do sandbox e rode de novo; nada foi executado nem contabilizado.
```

O cérebro conferiu a conta e a rede, limpou a variável por conta própria e repetiu; só então a delegação começou. Um cérebro que siga a mensagem ao pé da letra pode ficar preso na recusa. Visto em uma sessão; não verificado em versões anteriores do Codex nem no macOS. Código não alterado.

### Imagens depois da volta da cota (17/12/2026, 17:12Z–17:22Z)

Mesmas versões e mesmo commit. Estes resultados substituem a linha "blocked" do cérebro Astra na tabela acima.

| Etapa | Saída | Tempo | Resultado |
|---|---|---|---|
| Cérebro Astra 6.3 high → imagem Gemini → `duo apply` | 0 | 285 s | pass, 5 de 5 checagens; `gemini-4-neon-high` succeeded; `assets/hero.jpg`, 396.359 bytes |
| I-image, I-subagent-ids, I-apply, I-deny-nonimage, I-deny-type, I-path-arg (`--image-ext jpg`) | 0 | 336 s | 6/6 pass |

Com os 29 sem imagem, a bateria fecha em 35 pass, 0 fail e 0 inconclusive em duas rodadas; G2 n/a e F5 não executado. SHA-256 da imagem: `b48cb93a9e6b8c64d971f7f5b4a3f8639ea7e364fea5417b9533c5e8c1163fe6`, igual à evidência da ponte. Nenhuma inferência do Claude.

O achado do `CODEX_SANDBOX_NETWORK_DISABLED` se repetiu nesta segunda sessão: mesma recusa, conta real do usuário, e a delegação só começou depois que o cérebro limpou a variável no próprio processo. Portanto, este pass depende desse contorno feito pelo modelo.
