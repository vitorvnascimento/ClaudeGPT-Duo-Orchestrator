# Windows: atualização do agy e do Codex (2026-12-10)

Substituições: o nome de usuário do Windows aparece como `<user>` e qualquer e-mail como `<email>`. Nenhum token nem conteúdo de arquivo de autenticação foi lido ou incluído.

## Resumo

| Programa | Antes | Depois | Situação |
|---|---|---|---|
| agy | 1.5.28 | 1.5.28 | já estava em 1.5.28 quando conferi; `agy update` não foi rodado |
| Codex | 0.166.0 | 0.166.0 | NÃO atualizado: esperando a confirmação do Vitor nesta sessão |
| duo | 0.6.4 | 0.6.4 | sem mudança |

## Por que o Codex não foi atualizado

Não houve erro de comando. A instalação (`npm install -g @openai/codex@latest`) não foi rodada: nesta sessão do Windows ela precisa da confirmação do próprio Vitor, e a mensagem de outra sessão não substitui essa confirmação. A pergunta está feita a ele aqui e sem resposta até o momento deste commit. Além disso, havia 2 processos `codex` abertos na máquina na hora da conferência.

Não rodei delegação nem teste de imagem.

## Saídas

`agy --version`:

```text
1.5.28
```

`codex --version`:

```text
codex-cli 0.166.0
```

`npm ls -g @openai/codex` (o Codex veio do npm global):

```text
C:\Users\<user>\AppData\Roaming\npm
`-- @openai/codex@0.166.0
```

`codex login status`:

```text
Logged in using ChatGPT
```

`duo --version`:

```text
0.6.4
```

`duo doctor` (saída 0), em `%TEMP%\duo-smoke` recriado com `git init` e `duo init --brain claude --apply` (configuração padrão: Gemini desabilitado, sem os reconhecimentos de cobrança):

```text
duo doctor — win32/x64 node v24.22.1 | git version 2.55.0.windows.5
projeto: C:/Users/<user>/AppData/Local/Temp/duo-smoke | config: ok

[computer use — prerequisites]
  configuredOptIn=false | platform=win32 | macosSupported=false
  computer-use@openai-bundled: pluginPresent=true (optional legacy package; local cache only)
  unified-computer-use@openai-bundled: runtimePresent=true (local cache only)
  available=false (prerequisites only) | appEnforcement=codex-app-approvals | appsEnforcement=post-execution-detection
  Prerequisites missing: macOS required; project opt-in required (computerUse.enabled=true). Native boundary: Codex per-app approvals; approval may still block execution. Task apps are AFTER-THE-FACT detection, not prevention. Cache evidence does not verify activation, macOS permissions, any app approval or actual clicks; no UI or inference was invoked.

[claude]
  --effort: disponível
  C:\Users\<user>\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe (path) versão instalada 2.1.337 | publicada 2.1.341
  auth: subscription — authMethod=claude.ai apiProvider=firstParty — plano max
  uso extra/créditos: não verificável (ciência pendente)
  BLOQUEADO: não há interface oficial para verificar se créditos/uso extra estão ativos na conta claude. Confirme a ciência em .duo/config.json (billing.acknowledgeUnverifiableExtraUsage.claude=true) antes de delegar.

[codex]
  --config: disponível
  C:\Program Files\nodejs\node.exe (path) versão instalada 0.166.0 | publicada 0.175.0
  auth: subscription — Logged in using ChatGPT
  uso extra/créditos: não verificável (ciência pendente)
  contrato do catálogo (app-server model/list, superfície estável): ok
  BLOQUEADO: não há interface oficial para verificar se créditos/uso extra estão ativos na conta codex. Confirme a ciência em .duo/config.json (billing.acknowledgeUnverifiableExtraUsage.codex=true) antes de delegar.

[gemini]
  desligado (executors.gemini.enabled=false)

catálogo de modelos: sem cache: rode duo models
claude→codex (Claude cérebro, Codex executor): bloqueado (ver providers.codex.blockers)
codex→claude (Codex cérebro, Claude executor): bloqueado (ver providers.claude.blockers)
aviso: variáveis de API/gateway presentes no ambiente (removidas dos executores): ANTHROPIC_BASE_URL
aviso: CLI claude desatualizada (2.1.337 < 2.1.341): modelos mais novos podem não aparecer. Atualize com: npm i -g @anthropic-ai/claude-code@latest
aviso: CLI codex desatualizada (0.166.0 < 0.175.0): modelos mais novos podem não aparecer. Atualize com: npm i -g @openai/codex@latest
```

## `duo doctor` com o Gemini ligado no projeto de teste

Só `executors.gemini.enabled` foi mudado para true em `%TEMP%\duo-smoke\.duo\config.json`. Saída 0. Trecho a partir de `[gemini]`:

```text
[gemini]
  C:\Users\<user>\AppData\Local\agy\bin\agy.exe versão 1.5.28 | verificada: não | sandbox-exec: não se aplica (Windows: uma trava, decisão do dono)
  login: subscription — authMethod=consumer effective=keyring
  bloqueio: versão 1.5.28 do agy não verificada nesta plataforma; a saída de agy --version precisa ser exatamente uma versão verificada
  bloqueio: billing.acknowledgeUnverifiableExtraUsage.gemini=false

catálogo de modelos: sem cache: rode duo models
claude→codex (Claude cérebro, Codex executor): bloqueado (ver providers.codex.blockers)
codex→claude (Codex cérebro, Claude executor): bloqueado (ver providers.claude.blockers)
aviso: variáveis de API/gateway presentes no ambiente (removidas dos executores): ANTHROPIC_BASE_URL
aviso: CLI claude desatualizada (2.1.337 < 2.1.341): modelos mais novos podem não aparecer. Atualize com: npm i -g @anthropic-ai/claude-code@latest
aviso: CLI codex desatualizada (0.166.0 < 0.175.0): modelos mais novos podem não aparecer. Atualize com: npm i -g @openai/codex@latest
```

## Atualização do Codex (confirmada pelo Vitor nesta sessão: "Sim, atualize")

Processos `codex` abertos antes da instalação: 2.

- Antes: `codex-cli 0.166.0`
- Comando: `npm install -g @openai/codex@latest`, saída 0
- Depois: `codex-cli 0.175.0`

Saída da instalação:

```text
changed 2 packages in 9s
```

`npm ls -g @openai/codex`:

```text
C:\Users\<user>\AppData\Roaming\npm
`-- @openai/codex@0.175.0
```

`codex login status`:

```text
Logged in using ChatGPT
```

`duo doctor` depois da atualização (saída 0), a partir de `[codex]`:

```text
[codex]
  --config: disponível
  C:\Program Files\nodejs\node.exe (path) versão instalada 0.175.0 | publicada 0.175.0
  auth: subscription — Logged in using ChatGPT
  uso extra/créditos: não verificável (ciência pendente)
  contrato do catálogo (app-server model/list, superfície estável): ok
  BLOQUEADO: não há interface oficial para verificar se créditos/uso extra estão ativos na conta codex. Confirme a ciência em .duo/config.json (billing.acknowledgeUnverifiableExtraUsage.codex=true) antes de delegar.

[gemini]
  C:\Users\<user>\AppData\Local\agy\bin\agy.exe versão 1.5.28 | verificada: não | sandbox-exec: não se aplica (Windows: uma trava, decisão do dono)
  login: subscription — authMethod=consumer effective=keyring
  bloqueio: versão 1.5.28 do agy não verificada nesta plataforma; a saída de agy --version precisa ser exatamente uma versão verificada
  bloqueio: billing.acknowledgeUnverifiableExtraUsage.gemini=false

catálogo de modelos: sem cache: rode duo models
claude→codex (Claude cérebro, Codex executor): bloqueado (ver providers.codex.blockers)
codex→claude (Codex cérebro, Claude executor): bloqueado (ver providers.claude.blockers)
aviso: variáveis de API/gateway presentes no ambiente (removidas dos executores): ANTHROPIC_BASE_URL
aviso: CLI claude desatualizada (2.1.337 < 2.1.341): modelos mais novos podem não aparecer. Atualize com: npm i -g @anthropic-ai/claude-code@latest
```

A tabela do resumo no topo deste arquivo descreve o estado anterior a esta seção.

## Atualização do Claude Code (pedido do Vitor nesta sessão: "faça todas as atualizações, testes e etc")

- Antes: `2.1.337 (Claude Code)`
- Comando: `npm install -g @anthropic-ai/claude-code@latest`, saída 0, "changed 2 packages in 8s". O npm avisou que o script de pós-instalação do pacote (`postinstall: node install.cjs`) não foi executado, por não estar em `allowScripts`; nada foi mudado nessa configuração.
- Depois: `2.1.341 (Claude Code)`

Versões finais: agy 1.5.28, Codex 0.175.0, Claude Code 2.1.341, duo 0.6.4 (`duo update` responde "duo 0.6.4 está atualizado.").

Teste de delegação (Claude -> Codex e Codex -> Claude) ainda não rodado: o projeto de teste novo precisa dos reconhecimentos de cobrança em `.duo/config.json`, que só o Vitor marca.
