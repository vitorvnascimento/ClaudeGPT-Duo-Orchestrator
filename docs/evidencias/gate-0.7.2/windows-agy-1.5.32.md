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
- As três direções reais neste commit.
- Claude Code 2.1.351: não instalado até esta evidência.
