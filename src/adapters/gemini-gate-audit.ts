// Conferência dos passos do agy contra o log do gate. O agy ≥1.5.25 libera a ferramenta quando o hook falha, então a
// ponte exige, para cada chamada de ferramenta do fluxo principal, a própria decisão do gate.
// Fatos medidos no 1.5.30 (13/12/2026): a entrada do hook traz stepIdx e conversationId iguais ao step_index e ao
// conversation_id do stream, e a linha do log é gravada antes da resposta do hook (já está lá no DONE/ERROR). Recusa do
// próprio agy antes do hook ("unknown tool: ...") termina em ERROR sem linha. Chamadas internas de subagente não
// aparecem no stream (linhas sub:true; contadas à parte para imagem). Na retomada os índices continuam, sem repetir.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

type Line = { decision: string };
type Step = { key: string; tool: string; state: string; since: number };
// Recusas em que a ferramenta não rodou, pelo começo exato da mensagem do agy: nome desconhecido (antes do hook) e
// negação do gate do duo (sem a linha, o log falhou e o gate negou).
const NOT_RUN = /^(unknown tool:|tool call denied by pre-tool hook: duo-gate:)/;
const HOOK_DENIED = /^tool call denied by pre-tool hook:/;
const fail = (what: string) => `contenção do Gemini quebrada: ${what}; executor encerrado; resultado não integrado`;

export class GateAudit {
  private offset = 0;
  private partial = "";
  private seen = false;
  private readonly steps = new Map<number, Step>();
  private readonly lines = new Map<string, Line>();
  breach: string | null = null;

  constructor(private readonly logPath: string, private readonly graceMs: number) {}

  fail(what: string): string {
    this.breach ??= fail(what);
    return this.breach;
  }

  /** Linhas novas do log, lidas a partir do ponto em que parou; cada uma pela chave conversa + passo. */
  private ingest(final = false): void {
    if (this.breach) return;
    let text = "";
    try {
      if (!existsSync(this.logPath)) { if (this.seen) this.fail("o log do gate sumiu durante a execução"); return; }
      this.seen = true;
      const fd = openSync(this.logPath, "r");
      try {
        const size = fstatSync(fd).size;
        if (size < this.offset) { this.fail("o log do gate encolheu durante a execução"); return; }
        if (size > this.offset) {
          const buf = Buffer.alloc(size - this.offset);
          const n = readSync(fd, buf, 0, buf.length, this.offset);
          this.offset += n;
          text = buf.subarray(0, n).toString("utf8");
        }
      } finally { closeSync(fd); }
    } catch (e) { this.fail(`log do gate ilegível (${(e as Error).message})`); return; }
    const parts = (this.partial + text).split("\n");
    this.partial = parts.pop() ?? "";
    if (final && this.partial.trim()) { this.fail("linha incompleta no fim do log do gate"); return; }
    for (const raw of parts) {
      if (!raw.trim()) continue;
      let e: { tool?: unknown; decision?: unknown; sub?: unknown; stepIdx?: unknown; conversationId?: unknown };
      try { e = JSON.parse(raw) as typeof e; } catch { this.fail("linha ilegível no log do gate"); return; }
      // Sem passo e conversa a linha não se liga a nenhum passo do stream: não libera nada.
      if (e.sub === true || typeof e.stepIdx !== "number" || typeof e.conversationId !== "string") continue;
      const key = `${e.conversationId}:${e.stepIdx}`;
      if (this.lines.has(key)) { this.fail(`duas decisões do gate para o mesmo passo (${String(e.tool)})`); return; }
      this.lines.set(key, { decision: String(e.decision) });
    }
  }

  /** Evento de passo de ferramenta do fluxo principal. */
  step(conversation: unknown, index: unknown, tool: string, state: unknown, kind: string, error: string): void {
    if (this.breach) return;
    if (typeof index !== "number" || typeof state !== "string" || typeof conversation !== "string") { this.fail(`evento de ${tool} sem conversa, índice ou estado`); return; }
    let s = this.steps.get(index);
    if (s && s.tool !== tool) { this.fail(`o passo ${index} mudou de ${s.tool} para ${tool}`); return; }
    if (!s) { s = { key: `${conversation}:${index}`, tool, state: "ACTIVE", since: Date.now() }; this.steps.set(index, s); }
    this.ingest();
    if (state === "ACTIVE" || this.breach) return;
    s.state = state;
    const line = this.lines.get(s.key);
    if (state === "DONE") {
      if (line?.decision !== "allow") this.fail(`${tool} concluiu ${line ? "depois de negado" : "sem decisão"} do gate (o hook falhou e o agy liberou a ferramenta)`);
    } else if (!line) {
      if (!NOT_RUN.test(error)) this.fail(`${tool} terminou em ${state} sem decisão do gate`);
    } else if (line.decision !== "allow") {
      // Negado: a recusa tem de vir do hook (o subagente negado termina em ERROR sem mensagem).
      const refused = HOOK_DENIED.test(error) || (kind === "subagent" && error === "");
      if (!refused) this.fail(`${tool} negado pelo gate terminou em ${state} sem a recusa do hook (${error.slice(0, 80) || "sem mensagem"})`);
    }
  }

  /** Vigia: passo ACTIVE sem liberação além da folga; final = o agy terminou e nada pode ficar sem decisão.
   * cut = a ponte encerrou o agy (prazo, cancelamento): um passo ainda dentro da folga pode estar esperando o hook, que
   * morreu junto (Windows real, 1.5.30, 14/12/2026: G7 cortado com read_file à espera da decisão). Sem a liberação a
   * ferramenta só roda se o hook falhar, e as duas travas preventivas transformam essa falha em negação; passado da
   * folga, o hook já devia ter respondido e o passo conta como quebra. */
  check(now: number, final = false, cut = false): string | null {
    if (this.breach) return this.breach;
    this.ingest(final);
    for (const s of this.steps.values()) {
      if (s.state !== "ACTIVE" || this.lines.get(s.key)?.decision === "allow") continue;
      if ((final && !cut) || now - s.since > this.graceMs) return this.fail(`${s.tool} rodando sem liberação do gate${final ? " ao fim da execução" : ` há mais de ${this.graceMs / 1000} s`} (o hook falhou)`);
    }
    return this.breach;
  }
}

/** Liberações do gate para a ferramenta (sub: chamadas de subagente). Erro de leitura conta como nenhuma. */
export function gateAllows(logPath: string, tool: string, sub: boolean): number {
  try {
    return readFileSync(logPath, "utf8").split("\n").filter((l) => {
      try { const e = JSON.parse(l) as { tool?: unknown; decision?: unknown; sub?: unknown }; return e.tool === tool && e.decision === "allow" && (e.sub === true) === sub; } catch { return false; }
    }).length;
  } catch { return 0; }
}
