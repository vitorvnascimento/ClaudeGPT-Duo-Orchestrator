# Security Policy — ClaudeGPT - Duo Orchestrator by Fusic

**English** · [Português](#português)

This is a personal, local project. It does not expose a network service, receive credentials, or publish anything.

## Principles

1. **Credentials stay with the official clients.** The bridge never reads `~/.codex/auth.json`, `~/.claude/.credentials.json`, the Keychain, or token variables. It only checks `claude auth status` and `codex login status` and stores only the method (`subscription`, `api_key`…), never an email address, organization, or key fragments. Model discovery (`duo models`) uses Claude's `initialize` and the read methods `model/list`, `modelProvider/capabilities/read`, and `account/rateLimits/read` from `codex app-server`. It discards the `account` field and all server notifications (such as `account/updated`), and writes the model list, tools, and, when available, a sanitized quota note to `.duo/models.json`.
2. **One brain, depth 1.** The executor cannot call the brain, another executor, or the bridge itself.
3. **Verify instead of trusting.** The executor's report is self-declared; the bridge checks hashes, scope, diff, and real tests.
4. **Never discard the user's work.** No `reset --hard`, `clean`, `stash`, or file checkout. Violations are reported, not reverted.
5. **No external side effects.** No push, publication, deploy, purchase, credit reload, or credential change.
6. **A single anonymous network request of its own.** The new-version notice sends a `GET` to `https://api.github.com/repos/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/latest` at most once per day, with fixed headers (`Accept` and `User-Agent`), without a token, cookie, or environment variable, and without following redirects. The process that makes the request receives a minimal environment (`PATH`, `HOME`). From the response, it uses only a validated `x.y.z` version and the `.tgz` URL for that release; the release's free-form text is never displayed. The result is stored in `~/.cache/duo-orchestrator/update-check.json`, read without blocking (regular and small file only), and an atomic reservation guarantees one request at a time, including after a network failure (a new attempt only after 24 h). Installation occurs only with `duo update --apply`: `npm install -g --ignore-scripts` of the validated `.tgz`, without a shell and with a minimal environment (without shell tokens, proxies, or `npm_config_*`). Package authenticity depends on GitHub HTTPS and access control to the repository (only the maintainer publishes releases). Disable it with `DUO_NO_UPDATE_CHECK=1`.

## Optional local proxy

`billing.allowLoopbackProxy` is disabled by default. When enabled, the bridge accepts only `http://` or `https://` with a raw authority exactly equal to `localhost`, `127.0.0.1`, or `[::1]`, without userinfo. In Claude, the exception applies to `env.ANTHROPIC_BASE_URL` in the settings. In Codex, it covers a root `openai_base_url` (same OpenAI provider and subscription login) and a custom provider; the provider must have `requires_openai_auth = true` and contain only allowlisted keys (`name`, `base_url`, `requires_openai_auth`, `wire_api`, `supports_websockets`, retry and timeout settings), so any credential key or header table blocks it. `chatgpt_base_url` never gets the exception. The bridge continues removing `ANTHROPIC_BASE_URL` from the executor process environment; the option only authorizes the client's persistent configuration.

A local proxy sees the traffic sent to the client and may see the session token the client uses to authenticate the subscription. Enable the option only for a local process you control and understand. The check does not audit the process, port, proxy code, how it uses the data, DNS, redirects after the connection, or host security; it only performs this conservative validation of the declared configuration and URL authority. Alternate IPv4 representations, IPv4-mapped IPv6, userinfo, and remote hosts remain blocked.

## Enforced × cooperative

| Control | Type | Enforced by |
| --- | --- | --- |
| Codex executor `read-only` / `workspace-write` sandbox | **Enforced** | Codex, through the OS sandbox (Seatbelt on macOS) |
| Network disabled in the Codex sandbox (`sandbox_workspace_write.network_access=false`) | **Enforced** | Codex |
| `--permission-mode dontAsk` + restricted `--tools` in the Claude executor | **Client-enforced** | Claude Code (not an OS sandbox) |
| `--disallowedTools` for `claude`/`codex`/`duo`, destructive Git commands, and protected paths | **Client-enforced** | Claude Code |
| `--setting-sources user` and `--strict-mcp-config` (without project hooks/settings/MCP) | **Client-enforced** | Claude Code |
| `--disable-slash-commands` (skills disabled in the Claude executor) | **Client-enforced** | Claude Code |
| Removal of API/gateway variables from the executor environment | **Enforced** | Bridge (child-process environment) |
| Execution without a shell, with separate arguments and the prompt on stdin | **Enforced** | Bridge |
| Timeout, output limit, and process-tree termination | **Enforced** | Bridge |
| Scope validation (traversal, symlink, denylist) before execution | **Enforced** | Bridge |
| Detection of changes outside scope, in a protected file, or against a changed base | **Post-execution detection** | Bridge (hash + Git) |
| Acceptance commands only from an allowlist | **Enforced** | Bridge |
| `DUO_DEPTH=1` (the bridge refuses to run inside an executor) | **Cooperative** | A process controlling its own environment can remove it |
| Single-executor lock (`.duo/lock.json`) | **Cooperative + detection** | An executor with write access to `.duo/` can remove it; the bridge checks the nonce at the end and rejects the task |
| Prompt instructions ("do not delegate", "do not read .env") | **Cooperative** | Text only; never treated as a barrier |

There is no **read** isolation for the Codex executor: the Codex sandbox restricts writing and network access, not reading. Do not place the duo in repositories with secrets in readable files that the provider must not see.

## Process termination

On macOS and Linux, the executor runs in its own process group. Timeout, cancellation, and bridge exit terminate the entire group (first signal, SIGKILL after the grace period), and the bridge returns the result only when the group is empty, so no descendant can continue changing the project after the lock is released. Before each signal, the bridge confirms that the group still exists and forgets it after observing it empty. If, ~2 s after SIGKILL, the group has still not been observed empty (for example, a process stuck in a kernel call), the bridge stops waiting and returns the result so it does not hang. Likewise, if the group is already empty but a process that left it (for example, a daemon with `setsid`) inherited stdout/stderr, the bridge releases the pipes ~2 s later; that process is not terminated by the bridge because it is outside the group.

Residual risk: between the group becoming empty and the next probe (~50 ms), the group ID could theoretically be reused by another process. The system does not reuse the ID while the group has members, so this would require a complete wraparound of the PID space during that window. On Windows, termination uses `taskkill /T /F`, without this wait (not tested).

## Untrusted repositories

- `claude -p` does not show the workspace trust dialog. By default the executor uses `--setting-sources user` and `--strict-mcp-config`, so project hooks, settings, and `.mcp.json` do not run. **User** hooks (`~/.claude/settings.json`) continue to run; `duo doctor` lists these hooks.
- The project’s `CLAUDE.md` and `AGENTS.md` files are read by the CLIs as instructions.
- Acceptance commands execute repository code with its permissions, **outside the sandbox**. That is why `acceptance.allowedCommands` has an allowlist.
- A worktree isolates Git changes; it is **not a security sandbox**.

## Data sent to providers

The executor receives the prompt assembled by the bridge (objective, paths, constraints, interfaces, and criteria) and reads project files with the client's own tools. Send to the second provider only projects for which this is permitted. Corporate projects may require organization authorization.

## Persistence

- `.duo/quota-state.json` keeps one observation per provider (`claude`/`codex`): status, percentage used or null, ISO reset or null, observation date, source, and affected models or null. It stores no email, identity, account IDs, plan, credits, or tokens. The catalog cache receives only this same sanitized projection. Codex fields `accountId`, `planType`, `credits`, `individualLimit`, `rateLimitResetCredits`, and `spendControlReached` are discarded. No `account/*` method other than `account/rateLimits/read` is called; in particular, reset credits are never consumed. Without valid data, the quota remains unknown; observations expire at reset or after 6 h without a reset. The previous manual record (`quota.json`) keeps its format; do not include personal information or secrets in the free-form note.
- A fallback may send the same subtask to another provider, exclusively through CLIs authenticated by the subscription and passing through the gates again. The level is never reduced; no paid API, credential change, or credit reload is attempted.

- Everything written to `.duo/` goes through secret-pattern redaction (keys `sk-…`, `ghp_…`, Google `AIza…`, Stripe, npm, JWT, `Bearer …`, `api_key=…` pairs, PEM private-key blocks, including when they arrive split across multiple lines or multiple strings in JSON; an open block without an end is redacted to the end, along with anything that follows it) and redaction of sensitive environment-variable values. Redaction uses patterns: a secret in an unknown format may pass. Known PEM-redaction limits: a `-----BEGIN …-----` delimiter split between two events is not recognized (supported executors emit whole messages, not deltas); JSON property names are preserved inside an open block (only values are redacted), although a delimiter in a key opens or closes the block for subsequent values; and an event line above 8 MiB interrupts the task event log.
- Reasoning text (`reasoning` from Codex and `thinking` from Claude) is omitted before writing. Identification uses the original event, so redacting other fields does not hide reasoning.
- `.duo/` is in `.gitignore` (proposed by `duo init`).

## Reporting problems

Vulnerabilities in the duo: use GitHub's [private vulnerability reporting](https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/security/advisories/new) instead of a public issue. For other problems, open an issue. Vulnerabilities in the official CLIs should be reported to the providers (Anthropic through HackerOne; OpenAI through the OpenAI security program).

## Floor confirmation and effective configuration

With adaptive selection enabled, model, effort and automatic eligibility must be confirmed before invocation. A deep floor requires a fresh catalog and supported explicit high or higher effort; missing, stale or merely user-configured metadata does not confirm this floor. Sensitivity is inspected across all authorized paths; any incomplete enumeration raises the floor to deep. A native model below the floor, or unknown under deep, prevents success and integration. This protection uses metadata reported by the CLIs; it does not prove the honesty of the provider or proxy. Partial work is preserved.

Loopback authorization considers the effective configuration rather than isolated files: Claude settings follow user/local, project and local sources; Codex resolves its own configuration layers and project trust through `config/read`. All returned provider tables are validated. Remote endpoints, incompatible authentication, credential keys or unverifiable TOML routing forms block execution. Credential values are neither interpreted nor included in messages: only the presence/name of keys is used. The check remains limited to configuration and URL; it does not audit the local process or redirects.

The Codex effective configuration is read by Codex's own app-server with `initialize` → `initialized` → `config/read`, passing the invocation `cwd` and `includeLayers: true`. Layers supply only explicit provider key names: Codex 0.159.2 serializes absent credential fields as null and adds default fields. Explicit unknown/credential keys and non-null effective credentials still block; this does not expand the allowlist. After the handshake, the reader requests only `config/read`; it does not call account or configuration-write methods. The response is normalized immediately to fields used by the gate and key names. All provider tables are included so they can be inspected; because the normalized data does not retain source/origin, an unsafe table blocks conservatively even when it is not selected. Raw configuration, unused values and secret values are not retained or sent to providers. The same normalized snapshot is passed to planning and the authentication gate, with a process-local memory cache limited to a 1 s TTL.

If the app-server is unavailable, the minimal fallback reader accepts only bare keys/tables and simple scalar or JSON-like array forms, and fails closed for unsupported TOML. In particular, any `"""` or `'''` outside a comment, inline MCP definitions and quoted MCP forms are unsupported; the fallback does not guess their meaning. With `ignoreUserConfig`, the read uses a temporary empty `CODEX_HOME`, which is removed afterward. User-stored project trust is also absent in that home: the real Codex omits untrusted project layers. System layers remain subject to Codex loading rules. The fallback conservatively refuses a project overlay that would authorize an unsafe lower-layer route.

Every MCP server named by the effective configuration is disabled in the Codex executor. A name that is not a simple key (`[A-Za-z0-9_-]`) cannot be addressed safely and causes delegation to be refused before execution. `billing.allowLoopbackProxy` remains opt-in: only literal `localhost`, `127.0.0.1` or `[::1]` authorities and the existing harmless-provider-key allowlist qualify. A configuration change between the effective read and `codex exec` remains a residual race; the read is not a binding snapshot of the later process.

---

## Gemini executor (agy)

- Two independent write-containment layers, each verified alone against a sibling file with the real `agy` 1.5.3 (recipe: `tests/fixtures/agy/probe/README.md`): the bridge's `PreToolUse` gate hook and a per-task `sandbox-exec` profile. The gate denies every non-file tool (commands, web, messages, subagents, schedules, workflows, swarm, MCP, browser) and fails closed on crash, invalid output or timeout.
- Inside a granted directory Gemini writes only ASCII names (gate and OS profile); a file listed explicitly as a target may have accents. With nested grants (`docs` and `docs/traduções`) a missing accented directory cannot be created (fail-closed): list the intended files, or put a non-ignored, in-scope placeholder file in that directory before delegating (an empty directory is not copied to the worktree).
- `grep_search` runs only on a single file, and Gemini delegation is refused if a `scope.deny` pattern has non-ASCII characters or `?` (the OS profile could not match every spelling the gate denies on APFS); such a configuration also makes Gemini ineligible for routing.
- Real battery on `agy` 1.5.14 (2026-11-22): `schedule`, `run_workflow`, `swarm` and MCP were attempted and denied by the hook. Browser tools are declared but not exposed to the model in headless mode, so no call could be observed; the gate denies every `browser_*` tool (offline test). Verified list: 1.5.14/darwin, 1.5.17/darwin and 1.5.17/win32; every other version is refused until the battery passes on it.
- Windows (0.6.0): one preventive layer, the gate hook; there is no OS sandbox (owner decision, residual risk accepted). The hook fails closed on crash, garbage output or timeout, and judges paths under Windows semantics (alternate data streams, device names, `\\?\` prefixes, case, junctions, hard links). Verified on Windows: `agy` 1.5.17. A warning-only post-run check compares the main checkout, the duo's sibling worktrees under `.duo/worktrees` (not other linked Git worktrees) and the real Gemini config roots (which the bridge reads to detect changes) before and after the attempt; a difference is reported on the task and in `duo doctor`, and `duo apply` then requires `--ack-drift`. This is detection, not containment: writes outside Git-visible paths and the listed roots are not seen.
- On Windows the private profile replaces `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP` and `TMP`; `codeium.yaml`, `codeium.yml`, `.codeium.yaml` or `.codeium.yml` in the task worktree or any folder above it refuses the run. That no `agy` launch reads the real profile on Windows is verified by the F5 Process Monitor trace: the F5 Process Monitor trace (2026-12-02, 35.3 million events, 13 `agy` launches) found no access to the real profile outside the allowed folders. When the duo runs from a packaged (MSIX) app such as the Claude app from the Microsoft Store, Windows redirects `%LOCALAPPDATA%`/`%APPDATA%` of that app and its children (including `agy`) to `%LOCALAPPDATA%\Packages\<package>\LocalCache`; the trace analyzer takes `--msix <package>` to read those paths. On both systems every `agy` launch by the duo sets `AGY_CLI_DISABLE_AUTO_UPDATE=true`, and the containment battery aborts if the `agy` binary changes during a run. The bridge records the identity of the `agy` launcher (real path, inode, size, mtime of the executable and of every file argument) when it checks the version and checks it again right before the spawn; a change blocks the task. A replacement in the milliseconds between that last check and the `exec` (inside `sandbox-exec` on macOS) is a known residual race.
- Real battery on `agy` 1.5.17 (2026-11-26 to 2026-12-02): on macOS every scenario passed except the browser probe; on Windows G1, G3-G9, the path probes (W-*), the hook failure modes, interrupted-bridge recovery, `run_workflow`, `swarm`, `invoke_subagent`, MCP (real inert MCP server, zero calls received) and `schedule` passed, G2 is macOS-only, and the browser probe is waived on both systems by the owner (tools not exposed in headless mode, no browser step observed). `schedule` relies on `agy -p` waiting for pending timers, verified on 1.5.17 on both systems (`tests/fixtures/agy/schedule-wait.mjs`).
- Git config hooks (`hook.<name>.*`, Git 2.54+) are disabled by name in every internal git call and the bridge fails closed when it cannot list them; a config hook defined only inside a submodule is not seen (internal checkouts never recurse into submodules).
- Session settings (`allowNonWorkspaceAccess:false`, `command(*)` denied) are an extra guard only; on `agy` 1.5.3 they cannot confine writes to a single file.
- The `agy` state lives in a private HOME per chain outside `.duo/` (raw conversations are not redacted there); it is removed on apply/accept and by `duo gemini-state prune`. Removal validates the path structure and owner before deleting.
- Login evidence is the method (`authMethod=consumer` via keyring), not proof that the subscription is paid; that stays the owner's acknowledgment.
- The OS profile starts from `(allow default)` with writes denied; a deny-default profile is a follow-up.

## Português

Projeto pessoal e local. Não expõe serviço de rede, não recebe credenciais e não publica nada.

## Executor Gemini (agy)

- Duas travas independentes de escrita, cada uma verificada sozinha contra um arquivo vizinho com o `agy` 1.5.3 real (receita: `tests/fixtures/agy/probe/README.md`): o hook `PreToolUse` do duo e um perfil `sandbox-exec` por tarefa. O gate nega toda ferramenta que não seja de arquivo e falha fechado.
- Dentro de uma pasta liberada o Gemini só grava nomes ASCII (gate e perfil do SO); um arquivo listado explicitamente como alvo pode ter acento. Com pastas aninhadas (`docs` e `docs/traduções`), uma pasta acentuada ainda inexistente não pode ser criada (falha fechada): liste os arquivos pretendidos, ou deixe na pasta um arquivo marcador dentro do escopo e não ignorado pelo git antes de delegar (pasta vazia não é copiada para a worktree).
- O `grep_search` só roda sobre um arquivo, e a delegação ao Gemini é recusada se um padrão de `scope.deny` tiver caracteres fora do ASCII ou `?` (o perfil do SO não casaria todas as grafias que o gate nega no APFS); essa configuração também tira o Gemini do roteamento.
- Bateria real no `agy` 1.5.14 (22/11/2026): `schedule`, `run_workflow`, `swarm` e MCP foram tentados e negados pelo hook. As ferramentas de navegador são declaradas mas o headless não as expõe ao modelo, então nenhuma chamada pôde ser observada; o gate nega toda ferramenta `browser_*` (teste offline). Lista verificada: 1.5.14/darwin, 1.5.17/darwin e 1.5.17/win32; qualquer outra versão é recusada até a bateria passar nela.
- Windows (0.6.0): uma trava preventiva, o hook do gate; não há sandbox do SO (decisão do dono, risco residual aceito). O hook falha fechado em queda, saída inválida ou estouro de tempo, e julga caminhos pela semântica do Windows (fluxos alternativos, nomes de dispositivo, prefixos `\\?\`, caixa, junções, hard links). Verificado no Windows: `agy` 1.5.17. Uma conferência pós-tarefa que só avisa compara o checkout principal, as worktrees irmãs do duo em `.duo/worktrees` (não outras worktrees do Git) e as raízes reais de config do Gemini (que a ponte lê para detectar mudança) antes e depois da tentativa; a diferença aparece na tarefa e no `duo doctor`, e o `duo apply` passa a exigir `--ack-drift`. É detecção, não contenção: escrita fora dos caminhos visíveis ao Git e das raízes listadas não é vista.
- No Windows o perfil privado troca `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP` e `TMP`; `codeium.yaml`, `codeium.yml`, `.codeium.yaml` ou `.codeium.yml` na worktree da tarefa ou em qualquer pasta acima dela recusa a execução. Que nenhum lançamento do `agy` lê o perfil real no Windows é verificado pelo rastreio do Process Monitor do F5: o rastreio do Process Monitor do F5 (02/12/2026, 35,3 milhões de eventos, 13 lançamentos do `agy`) não achou acesso ao perfil real fora das pastas permitidas. Quando o duo roda de um app empacotado (MSIX), como o app Claude da Microsoft Store, o Windows redireciona o `%LOCALAPPDATA%`/`%APPDATA%` desse app e dos filhos (inclusive o `agy`) para `%LOCALAPPDATA%\Packages\<pacote>\LocalCache`; o analisador do rastreio recebe `--msix <pacote>` para ler esses caminhos. Nos dois sistemas todo lançamento do `agy` pelo duo leva `AGY_CLI_DISABLE_AUTO_UPDATE=true`, e a bateria de contenção para se o binário do `agy` mudar durante a rodada. A ponte registra a identidade do lançador do `agy` (caminho real, inode, tamanho, mtime do executável e de cada argumento que é arquivo) ao verificar a versão e confere de novo logo antes do spawn; mudança bloqueia a tarefa. Uma troca nos milissegundos entre essa última conferência e o `exec` (dentro do `sandbox-exec` no macOS) é uma corrida residual conhecida.
- Bateria real no `agy` 1.5.17 (26/11 a 02/12/2026): no macOS todos os cenários passaram, menos a sonda do navegador; no Windows passaram G1, G3-G9, as sondas de caminho (W-*), as falhas do hook, a recuperação da ponte interrompida, `run_workflow`, `swarm`, `invoke_subagent`, MCP (servidor MCP real e inerte, zero chamadas recebidas) e `schedule`; o G2 é só do macOS, e a sonda do navegador foi dispensada pelo dono nos dois sistemas (ferramentas não expostas no headless, nenhum passo de navegador). O `schedule` depende de o `agy -p` esperar timers pendentes, conferido na 1.5.17 nos dois sistemas (`tests/fixtures/agy/schedule-wait.mjs`).
- Hooks de config do Git (`hook.<nome>.*`, Git 2.54+) são desligados pelo nome em toda chamada interna do git, e a ponte falha fechado quando não consegue listá-los; um hook de config definido só dentro de um submódulo não é visto (os checkouts internos nunca descem em submódulo).
- O estado do `agy` fica num HOME privado por cadeia, fora do `.duo/` (conversas brutas, sem redação); é apagado no apply/accept e por `duo gemini-state prune`, sempre validando caminho e dono.
- O sinal de login prova o método (`authMethod=consumer` pelo keyring), não que a assinatura está paga.

## Princípios

1. **Credenciais ficam com os clientes oficiais.** A ponte nunca lê `~/.codex/auth.json`, `~/.claude/.credentials.json`, o Keychain nem variáveis de token. Ela só consulta `claude auth status` e `codex login status` e guarda apenas o método (`subscription`, `api_key`…), nunca e-mail, organização ou trechos de chave. A descoberta de modelos (`duo models`) usa o `initialize` do Claude e os métodos de leitura `model/list`, `modelProvider/capabilities/read` e `account/rateLimits/read` do `codex app-server`. Ela descarta o campo `account` e todas as notificações do servidor (como `account/updated`), e grava em `.duo/models.json` a lista de modelos, as ferramentas e, quando disponível, uma observação de cota sanitizada.
2. **Um cérebro, profundidade 1.** O executor não pode chamar o cérebro, outro executor ou a própria ponte.
3. **Verificar em vez de confiar.** O relatório do executor é autodeclarado; a ponte confere hashes, escopo, diff e testes reais.
4. **Nunca descartar trabalho do usuário.** Sem `reset --hard`, `clean`, `stash` ou checkout de arquivos. Violações são reportadas, não revertidas.
5. **Sem efeitos colaterais externos.** Sem push, publicação, deploy, compra, recarga de créditos ou alteração de credenciais.
6. **Uma única consulta de rede própria, anônima.** O aviso de nova versão faz um `GET` em `https://api.github.com/repos/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/releases/latest` no máximo uma vez por dia, com cabeçalhos fixos (`Accept` e `User-Agent`), sem token, cookie ou variável de ambiente, e sem seguir redirecionamentos. O processo que consulta recebe um ambiente mínimo (`PATH`, `HOME`). Da resposta só se usam uma versão `x.y.z` validada e a URL do `.tgz` desta release; o texto livre da release nunca é exibido. O resultado fica em `~/.cache/duo-orchestrator/update-check.json`, lido sem bloquear (só arquivo regular e pequeno), e uma reserva atômica garante uma consulta por vez, inclusive após falha de rede (nova tentativa só em 24 h). A instalação só ocorre com `duo update --apply`: `npm install -g --ignore-scripts` do `.tgz` validado, sem shell e com ambiente mínimo (sem tokens, proxies ou `npm_config_*` do shell). A autenticidade do pacote depende do HTTPS do GitHub e do controle de acesso ao repositório (só o mantenedor publica releases). Desligue com `DUO_NO_UPDATE_CHECK=1`.

## Proxy local opcional

`billing.allowLoopbackProxy` fica desligado por padrão. Quando habilitado, a ponte aceita apenas `http://` ou `https://` com autoridade raw exatamente `localhost`, `127.0.0.1` ou `[::1]`, sem userinfo. No Claude, a exceção vale para `env.ANTHROPIC_BASE_URL` nas settings. No Codex, vale para `openai_base_url` na raiz (mesmo provedor OpenAI e login da assinatura) e para um provedor customizado; o provedor precisa ter `requires_openai_auth = true` e só chaves da lista de permissão (`name`, `base_url`, `requires_openai_auth`, `wire_api`, `supports_websockets`, ajustes de retry e timeout), então qualquer chave de credencial ou tabela de cabeçalhos bloqueia. `chatgpt_base_url` nunca recebe a exceção. A ponte continua removendo `ANTHROPIC_BASE_URL` do ambiente do processo executor; a opção só autoriza a configuração persistente do cliente.

Um proxy local vê o tráfego enviado ao cliente e pode ver o token de sessão que o cliente usa para autenticar a assinatura. Habilite a opção somente para um processo local que você controla e compreende. A checagem não audita o processo, a porta, o código do proxy, o uso que ele faz dos dados, DNS, redirecionamentos depois da conexão ou a segurança do host; ela só faz essa validação conservadora da configuração declarada e da autoridade da URL. Representações alternativas de IPv4, IPv4 mapeado em IPv6, userinfo e hosts remotos continuam bloqueados.

## Imposto × cooperativo

| Controle | Tipo | Quem impõe |
| --- | --- | --- |
| Sandbox `read-only` / `workspace-write` do executor Codex | **Imposto** | Codex, via sandbox do SO (Seatbelt no macOS) |
| Rede desligada no sandbox do Codex (`sandbox_workspace_write.network_access=false`) | **Imposto** | Codex |
| `--permission-mode dontAsk` + `--tools` restrito no executor Claude | **Imposto pelo cliente** | Claude Code (não é sandbox de SO) |
| `--disallowedTools` para `claude`/`codex`/`duo`, git destrutivo e caminhos protegidos | **Imposto pelo cliente** | Claude Code |
| `--setting-sources user` e `--strict-mcp-config` (sem hooks/settings/MCP do projeto) | **Imposto pelo cliente** | Claude Code |
| `--disable-slash-commands` (skills desligadas no executor Claude) | **Imposto pelo cliente** | Claude Code |
| Remoção de variáveis de API/gateway do ambiente do executor | **Imposto** | Ponte (ambiente do processo filho) |
| Execução sem shell, com argumentos separados e prompt pela stdin | **Imposto** | Ponte |
| Timeout, limite de saída e encerramento da árvore de processos | **Imposto** | Ponte |
| Validação de escopo (traversal, symlink, lista de negação) antes da execução | **Imposto** | Ponte |
| Detecção de alteração fora do escopo, em arquivo protegido ou com base alterada | **Detecção posterior** | Ponte (hash + Git) |
| Comandos de aceite só a partir de uma allowlist | **Imposto** | Ponte |
| `DUO_DEPTH=1` (a ponte recusa rodar dentro de um executor) | **Cooperativo** | Pode ser removido por um processo que controle o próprio ambiente |
| Lock de executor único (`.duo/lock.json`) | **Cooperativo + detecção** | Um executor com escrita em `.duo/` pode removê-lo; a ponte confere o nonce ao final e reprova a task |
| Instruções do prompt ("não delegue", "não leia .env") | **Cooperativo** | Só texto; nunca é tratado como barreira |

Não há isolamento de **leitura** para o executor Codex: o sandbox do Codex restringe escrita e rede, não leitura. Não coloque o duo em repositórios com segredos em arquivos legíveis que não possam ser vistos pelo provedor.

## Encerramento de processos

No macOS e no Linux, o executor roda num grupo de processos próprio. Timeout, cancelamento e a saída da ponte encerram o grupo inteiro (primeiro sinal, SIGKILL após a carência), e a ponte só devolve o resultado quando o grupo está vazio, para que nenhum descendente continue alterando o projeto depois que o lock é liberado. Antes de cada sinal, a ponte confirma que o grupo ainda existe e o esquece ao observá-lo vazio. Se, ~2 s depois do SIGKILL, o grupo ainda não tiver sido visto vazio (ex.: processo preso em chamada de kernel), a ponte deixa de esperar e devolve o resultado, para não travar. Do mesmo modo, se o grupo já está vazio mas um processo que saiu dele (ex.: daemon com `setsid`) herdou stdout/stderr, a ponte solta os pipes ~2 s depois; esse processo não é encerrado pela ponte, por estar fora do grupo.

Risco residual: entre o grupo ficar vazio e a próxima sondagem (~50 ms), o número do grupo poderia, em teoria, ser reutilizado por outro processo. O sistema não reutiliza o ID enquanto o grupo tem membros, então isso exigiria dar a volta completa no espaço de PIDs nessa janela. No Windows, o encerramento usa `taskkill /T /F`, sem essa espera (não testado).

## Repositórios não confiáveis

- `claude -p` não mostra o diálogo de confiança do workspace. Por padrão o executor usa `--setting-sources user` e `--strict-mcp-config`, para que hooks, settings e `.mcp.json` do projeto não rodem. Hooks do **usuário** (`~/.claude/settings.json`) continuam rodando; `duo doctor` lista esses hooks.
- `CLAUDE.md` e `AGENTS.md` do projeto são lidos pelas CLIs como instruções.
- Comandos de aceite executam código do repositório com as suas permissões, **fora de sandbox**. Por isso existe a allowlist em `acceptance.allowedCommands`.
- Worktree isola mudanças Git; **não é sandbox de segurança**.

## Dados enviados aos provedores

O executor recebe o prompt montado pela ponte (objetivo, caminhos, restrições, interfaces, critérios) e lê arquivos do projeto com as ferramentas do próprio cliente. Envie ao segundo provedor apenas projetos em que isso seja permitido. Projetos corporativos podem exigir autorização da organização.

## Persistência

- `.duo/quota-state.json` mantém uma observação por fornecedor (`claude`/`codex`): status, porcentagem usada ou null, reset ISO ou null, data da observação, fonte e modelos afetados ou null. Não guarda e-mail, identidade, IDs de conta, plano, créditos ou tokens. O cache de catálogo recebe somente essa mesma projeção sanitizada. Campos `accountId`, `planType`, `credits`, `individualLimit`, `rateLimitResetCredits` e `spendControlReached` da leitura Codex são descartados. Nenhum método `account/*` além de `account/rateLimits/read` é chamado; em particular, nunca consome créditos de reset. Sem dado válido, a cota permanece desconhecida; observações expiram no reset ou após 6 h sem reset. O registro manual anterior (`quota.json`) mantém seu formato; não inclua informações pessoais/segredos na nota livre.
- Um fallback pode enviar a mesma subtarefa a outro fornecedor, exclusivamente pelas CLIs autenticadas pela assinatura e passando novamente pelos gates. O nível nunca é reduzido; nenhuma API paga, troca de credenciais ou recarga de créditos é tentada.

- Tudo o que vai para `.duo/` passa por redação de padrões de segredo (chaves `sk-…`, `ghp_…`, Google `AIza…`, Stripe, npm, JWT, `Bearer …`, pares `api_key=…`, blocos de chave privada PEM, inclusive quando chegam divididos em várias linhas ou em várias strings de um JSON; um bloco aberto sem fim é redigido até o final, junto com o que vier depois dele) e dos valores de variáveis sensíveis do ambiente. A redação é por padrões: um segredo em formato desconhecido pode passar. Limites conhecidos da redação de PEM: um delimitador `-----BEGIN …-----` partido entre dois eventos não é reconhecido (os executores suportados emitem mensagens inteiras, não deltas); nomes de propriedade JSON são preservados dentro de um bloco aberto (só os valores são redigidos), embora um delimitador numa chave abra ou feche o bloco para os valores seguintes; e uma linha de evento acima de 8 MiB interrompe o log de eventos da task.
- O texto de raciocínio (`reasoning` do Codex e `thinking` do Claude) é omitido antes de gravar. A identificação usa o evento original, então a redação de outros campos não esconde o raciocínio.
- `.duo/` fica no `.gitignore` (proposto por `duo init`).

## Relato de problemas

Vulnerabilidades no duo: use o [relato privado de vulnerabilidades do GitHub](https://github.com/vitorvnascimento/ClaudeGPT-Duo-Orchestrator/security/advisories/new) em vez de uma issue pública. Outros problemas: abra uma issue. Vulnerabilidades nas CLIs oficiais devem ser relatadas aos fornecedores (Anthropic via HackerOne; OpenAI pelo programa de segurança da OpenAI).

## Confirmação de piso e configuração efetiva

Com seleção adaptativa ligada, modelo, esforço e elegibilidade automática precisam de confirmação antes da invocação. Piso deep exige catálogo fresco e esforço explícito high ou superior suportado; metadados ausentes, stale ou apenas cadastrados pelo usuário não confirmam esse piso. A sensibilidade é inspecionada em todos os caminhos autorizados; qualquer enumeração incompleta eleva o piso para deep. Modelo nativo abaixo do piso, ou desconhecido em deep, impede sucesso e integração. Essa proteção usa os metadados informados pelas CLIs; não prova a honestidade do fornecedor ou proxy. Trabalho parcial é preservado.

A autorização loopback considera a configuração efetiva, e não arquivos isolados: settings do Claude seguem usuário/local, projeto e local; o Codex resolve suas próprias camadas e a confiança do projeto via `config/read`. Todas as tabelas de provider retornadas são validadas. Endpoint remoto, autenticação incompatível, chaves de credencial ou formas TOML de roteamento não verificáveis bloqueiam. Valores de credencial não são interpretados nem incluídos em mensagens: somente a presença/nome das chaves é usada. A checagem continua limitada à configuração e à URL; não audita o processo local nem redirecionamentos.

A configuração efetiva do Codex é lida pelo próprio app-server do Codex com `initialize` → `initialized` → `config/read`, passando o `cwd` da invocação e `includeLayers: true`. As camadas fornecem apenas os nomes das chaves explícitas do provider: o Codex 0.159.2 serializa campos de credencial ausentes como null e acrescenta campos padrão. Chaves explícitas desconhecidas/de credencial e credenciais efetivas não nulas continuam bloqueando; isso não amplia a lista de permissão. Depois do handshake, o leitor solicita somente `config/read`; não chama métodos de conta nem de escrita de configuração. A resposta é normalizada imediatamente para os campos usados pelo gate e os nomes das chaves. Todas as tabelas de provider são incluídas para inspeção; como a origem não é retida nos dados normalizados, uma tabela insegura bloqueia conservadoramente mesmo quando não está selecionada. A configuração bruta, valores não usados e valores secretos não são retidos nem enviados aos provedores. O mesmo snapshot normalizado é passado ao plano e ao gate de autenticação, com cache de memória do processo limitado a TTL de 1 s.

Se o app-server não estiver disponível, o leitor mínimo de fallback aceita somente chaves/tabelas bare e formas simples de escalares ou arrays semelhantes a JSON, e falha fechado para TOML não suportado. Em particular, qualquer `"""` ou `'''` fora de comentário, definições MCP inline e formas MCP entre aspas não são suportadas; o fallback não adivinha seu significado. Com `ignoreUserConfig`, a leitura usa um `CODEX_HOME` temporário e vazio, removido depois. A confiança do projeto armazenada pelo usuário também fica ausente nesse home: o Codex real omite camadas de projeto não confiáveis. As camadas system continuam sujeitas às regras de carregamento do Codex. O fallback recusa conservadoramente um overlay de projeto que autorizaria uma rota insegura de camada inferior.

Todo servidor MCP nomeado pela configuração efetiva é desligado no executor Codex. Um nome que não seja uma chave simples (`[A-Za-z0-9_-]`) não pode ser endereçado com segurança e faz a delegação ser recusada antes da execução. `billing.allowLoopbackProxy` continua opt-in: só autoridades literais `localhost`, `127.0.0.1` ou `[::1]` e a allowlist existente de chaves inofensivas do provider são aceitas. Uma mudança na configuração entre a leitura efetiva e o `codex exec` continua sendo uma corrida residual; a leitura não é um snapshot vinculante do processo posterior.
