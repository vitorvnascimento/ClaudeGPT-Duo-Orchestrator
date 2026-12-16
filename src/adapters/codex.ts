// Adaptador do Codex via `codex exec --json` (CLI oficial, login ChatGPT).
// Não usa `codex mcp-server` nem o binário embutido na extensão do VS Code.
import { homedir } from "node:os";
import { join } from "node:path";
import type { EffectiveCodexConfig } from "../permissions/codex-effective-config.js";
import { computerUseBlockReason } from "../permissions/computer-use.js";
import { codexMcpServerNames } from "../permissions/auth.js";
import { loadSchema, validate } from "../schema.js";
import { isWriteKind, type ExecutorReport } from "../state/types.js";
import { writeExecutorSchema } from "./report-schema.js";
import {
  classifyErrorText,
  extractJson,
  numericFields,
  type ExecutorAdapter,
  type InvocationInput,
  type InvocationPlan,
  type ParsedOutcome,
  type StreamParser,
} from "./types.js";

const KNOWN_ITEM_TYPES = new Set([
  "agent_message",
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  // codex-cli 0.178.0: par started/completed em volta de cada ferramenta, só com id/type/tool (sem conteúdo).
  "tool_call",
  "web_search",
  "todo_list",
  "plan_update",
  "error",
]);

export class CodexAdapter implements ExecutorAdapter {
  readonly provider = "codex" as const;

  plan(input: InvocationInput, effective?: EffectiveCodexConfig | null): InvocationPlan {
    const { caps, cfg } = input;
    const computerUse = input.needs.includes("computer_use");
    const cuReason = computerUseBlockReason({ needs: input.needs, apps: input.apps, executor: "codex" }, cfg.computerUse?.enabled === true);
    if (cuReason) throw new Error(cuReason);
    const writes = isWriteKind(input.kind);
    const enforced: string[] = [];
    const schemaPath = writeExecutorSchema(input.artifactsDir, computerUse);
    const lastMessagePath = !computerUse && caps.flags.outputLastMessage ? join(input.artifactsDir, "last-message.json") : null;
    const sandbox = writes ? "workspace-write" : "read-only";
    // `codex exec resume` (0.157.1) não aceita --sandbox/--cd: as opções vão depois do subcomando,
    // o sandbox via -c sandbox_mode e o diretório pelo cwd do processo.
    const resuming = input.resumeSessionId !== null;
    if (resuming && !caps.flags.config) throw new Error("esta versão do codex não anuncia --config, necessário para aplicar o sandbox na retomada");
    const args = [...input.resolved.prefixArgs, "exec", ...(resuming ? ["resume"] : []), "--json"];
    if (resuming) args.push("--config", `sandbox_mode="${sandbox}"`);
    else args.push("--sandbox", sandbox);
    enforced.push(`sandbox=${sandbox} (imposto pelo SO via Codex; leitura de disco não é restringida)`);
    if (writes && caps.flags.config) {
      args.push("--config", "sandbox_workspace_write.network_access=false");
      enforced.push("rede desativada no sandbox (impede chamar outra IA a partir do executor)");
    }
    if (!resuming) args.push("--cd", input.cwd);
    args.push("--output-schema", schemaPath);
    if (lastMessagePath) args.push("--output-last-message", lastMessagePath);
    if (cfg.executors.codex.ignoreUserConfig && caps.flags.ignoreUserConfig) {
      args.push("--ignore-user-config");
      enforced.push("ignore-user-config (MCPs/perfis do usuário não carregados)");
    }
    if (computerUse) {
      if (!caps.flags.config || !caps.flags.enable || !caps.flags.disable) throw new Error("computer use exige --config, --enable e --disable");
      if (!effective || effective.pluginKeys === null || effective.mcpKeys === null) throw new Error("computer use exige enumeração verificável de plugins e MCPs efetivos");
      if (writes) args.push("--config", "sandbox_workspace_write.writable_roots=[]");
      // Codex 0.166 splits dotted override keys even when quoted.
      const safeName = (name: string) => /^[A-Za-z0-9_@-]{1,200}$/.test(name);
      if (![...effective.pluginKeys, ...effective.mcpKeys].every(safeName)) throw new Error("identificador de plugin ou MCP não pode ser isolado com segurança");
      args.push("--disable", "hooks", "--disable", "apps", "--enable", "plugins", "--config", "plugins._default.enabled=false");
      for (const name of effective.pluginKeys) if (name !== "unified-computer-use@openai-bundled") args.push("--config", `plugins.${name}.enabled=false`);
      args.push("--config", "plugins.unified-computer-use@openai-bundled.enabled=true");
      for (const name of effective.mcpKeys) args.push("--config", `mcp_servers.${name}.enabled=false`);
      enforced.push("somente o plugin unified-computer-use habilitado; hooks, conectores Apps e MCPs configurados desligados");
    } else if (cfg.executors.codex.disableUserExtensions) {
      // Hooks de plugins do usuário (ex.: Ruflo) gravavam arquivos no projeto durante a delegação real.
      if (caps.flags.disable) {
        args.push("--disable", "hooks", "--disable", "plugins");
        enforced.push("hooks e plugins do usuário desligados no executor (--disable hooks/plugins)");
      }
      // Servidores MCP do usuário: sem modo interativo, chamadas que pedem aprovação falham e travam a tarefa
      // (ex.: ler um arquivo por um MCP). Mesmo princípio do --strict-mcp-config do executor Claude.
      const home = input.env.HOME ?? homedir();
      const mcp = codexMcpServerNames(input.env, home, input.cwd, cfg.executors.codex.ignoreUserConfig && caps.flags.ignoreUserConfig, effective);
      if (mcp.unsupported.length) throw new Error(`servidores MCP do Codex em forma que a ponte não consegue desligar: ${mcp.unsupported.join("; ")}`);
      if (mcp.names.length && !caps.flags.config) throw new Error("esta versão do codex não anuncia --config, necessário para desligar servidores MCP");
      for (const name of mcp.names) args.push("--config", `mcp_servers.${name}.enabled=false`);
      if (mcp.names.length) enforced.push(`servidores MCP do usuário desligados no executor: ${mcp.names.join(", ")}`);
    }
    if (input.model) args.push("--model", input.model);
    if (input.effort) {
      if (!caps.flags.config) throw new Error("esforço solicitado, mas esta versão do codex não anuncia --config");
      args.push("--config", `model_reasoning_effort="${input.effort}"`);
    }
    if (!computerUse) {
      if (!caps.flags.config) throw new Error("esta versão do codex não anuncia --config, necessário para desligar computer use");
      args.push("--config", "plugins.unified-computer-use@openai-bundled.enabled=false");
    }
    if (input.needs.includes("image_generation")) {
      if (!caps.flags.enable) throw new Error("esta versão do codex não anuncia --enable, necessário para ligar image_generation");
      args.push("--enable", "image_generation");
      enforced.push("ferramenta image_generation habilitada explicitamente");
    }
    if (input.resumeSessionId) args.push(input.resumeSessionId, "-");
    else args.push("-");
    return {
      command: input.resolved.command,
      args,
      stdin: input.prompt,
      cwd: input.cwd,
      env: input.env,
      firstSignal: "SIGTERM",
      lastMessagePath,
      enforced,
    };
  }

  parser(onThreadStarted?: (id: unknown) => void, onIncomplete?: () => void): StreamParser {
    const events = { total: 0, unknown: 0, malformed: 0 };
    const unknownTypes = new Set<string>();
    let sessionId: string | null = null;
    let turnCompleted = false;
    let failure: string | null = null;
    let lastAgentMessage: string | null = null;
    let usage: Record<string, number> | null = null;
    let turns = 0;
    const warnings: string[] = [];
    return {
      onLine(line: string) {
        events.total++;
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line) as Record<string, unknown>;
          if (!ev || typeof ev !== "object" || Array.isArray(ev)) throw new Error("invalid event");
        } catch {
          onIncomplete?.();
          events.malformed++;
          return;
        }
        const type = String(ev.type ?? "");
        switch (type) {
          case "thread.started":
            onThreadStarted?.(ev.thread_id);
            if (typeof ev.thread_id === "string") sessionId = ev.thread_id;
            break;
          case "turn.started":
            turns++;
            break;
          case "turn.completed": {
            turnCompleted = true;
            const u = numericFields(ev.usage);
            if (u) {
              usage = usage ?? {};
              for (const [k, v] of Object.entries(u)) usage[k] = (usage[k] ?? 0) + v;
            }
            break;
          }
          case "turn.failed": {
            const err = ev.error as { message?: unknown } | undefined;
            failure = typeof err?.message === "string" ? err.message : "turn.failed";
            break;
          }
          case "error":
            failure = typeof ev.message === "string" ? ev.message : "error";
            break;
          case "item.started":
          case "item.updated":
          case "item.completed": {
            const item = ev.item as Record<string, unknown> | undefined;
            const itemType = String(item?.type ?? "");
            if (!KNOWN_ITEM_TYPES.has(itemType)) {
              onIncomplete?.();
              events.unknown++;
              unknownTypes.add(`item:${itemType || "?"}`);
            }
            // Texto de raciocínio (reasoning) nunca é guardado.
            if (type === "item.completed" && itemType === "agent_message" && typeof item?.text === "string") lastAgentMessage = item.text;
            if (type === "item.completed" && itemType === "error" && typeof item?.message === "string" && warnings.length < 10) warnings.push(item.message.slice(0, 300));
            break;
          }
          default:
            onIncomplete?.();
            events.unknown++;
            unknownTypes.add(type || "(sem type)");
        }
      },
      finish(lastMessage: string | null): ParsedOutcome {
        const base: ParsedOutcome = {
          sessionId,
          reportedModel: null,
          report: null,
          reportErrors: [],
          errorKind: null,
          errorMessage: null,
          usage,
          cacheSemantics:
            "Codex: cached_input_tokens é subconjunto de input_tokens (semântica OpenAI). cache_write_input_tokens (observado na 0.157.1) e reasoning_output_tokens não têm relação documentada com os demais: não somar.",
          costUsd: null,
          numTurns: turns || null,
          durationMs: null,
          events,
          unknownTypes: [...unknownTypes],
          permissionDenials: 0,
          rateLimit: null,
          warnings,
        };
        if (failure && !turnCompleted) {
          const kind = classifyErrorText(failure);
          return { ...base, errorKind: kind === "unknown" ? "error_envelope" : kind, errorMessage: failure.slice(0, 500) };
        }
        if (!turnCompleted) return { ...base, errorKind: "incomplete_stream", errorMessage: "stream terminou sem turn.completed" };
        const text = lastMessage ?? lastAgentMessage;
        if (!text) return { ...base, errorKind: "invalid_report", errorMessage: "nenhuma mensagem final do agente" };
        let candidate: unknown;
        try {
          candidate = extractJson(text);
        } catch {
          return { ...base, errorKind: "invalid_report", errorMessage: "mensagem final não é JSON" };
        }
        const errs = validate(loadSchema("executor-report"), candidate);
        if (errs.length) return { ...base, errorKind: "invalid_report", reportErrors: errs, errorMessage: "relatório fora do schema" };
        return { ...base, report: candidate as ExecutorReport };
      },
    };
  }
}
