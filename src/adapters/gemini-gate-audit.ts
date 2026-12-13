// Conferência dos passos do agy contra o log do gate. O agy ≥1.5.25 libera a ferramenta quando o hook falha, então a
// ponte exige, para cada chamada de ferramenta do fluxo principal, a própria decisão do gate.
// Fatos medidos no 1.5.30: o passo sai ACTIVE e o hook roda em seguida (um de cada vez); a decisão vai para o log antes
// da resposta, então já está lá quando chega o DONE/ERROR. Recusa do próprio agy antes do hook ("unknown tool: ...")
// termina em ERROR sem linha. Chamadas internas de subagente não aparecem no stream (linhas sub:true).
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathDigest, rawPathArgs } from "./gemini-gate.js";

type Line = { decision: string; digests: string[] };
type Step = { tool: string; state: string; since: number; digests: string[]; line: Line | null };
// Recusas em que a ferramenta não rodou: nome desconhecido (antes do hook), negação do próprio gate do duo (o motivo
// vem do hook; sem a linha, o log falhou e o gate negou) e regra de negação da configuração do agy.
const NOT_RUN = /^unknown tool:|denied by pre-tool hook: duo-gate:|Matches user-configured deny rule/;
const fail = (what: string) => `contenção do Gemini quebrada: ${what}; executor encerrado; resultado não integrado`;

export class GateAudit {
  private offset = 0;
  private partial = "";
  private readonly steps = new Map<number, Step>();
  private readonly queue = new Map<string, Line[]>();
  private readonly nonce: string | null;
  breach: string | null = null;

  constructor(private readonly logPath: string, private readonly graceMs: number) {
    let nonce: string | null = null;
    try { nonce = (JSON.parse(readFileSync(join(dirname(logPath), "allowlist.json"), "utf8")) as { nonce?: unknown }).nonce as string ?? null; } catch { nonce = null; }
    this.nonce = typeof nonce === "string" ? nonce : null;
  }

  private digests(params: unknown): string[] {
    return this.nonce ? rawPathArgs(params).map((raw) => pathDigest(this.nonce as string, raw)) : [];
  }

  private set(what: string): string {
    this.breach ??= fail(what);
    return this.breach;
  }

  /** Pega a decisão para o passo: a do mesmo caminho, senão a mais antiga (os hooks rodam na ordem dos passos). */
  private take(list: Line[], digests: string[]): Line | undefined {
    const i = digests.length ? list.findIndex((l) => l.digests.length && l.digests.join() === digests.join()) : -1;
    return list.splice(i >= 0 ? i : 0, 1)[0];
  }

  /** Linhas novas do log (lidas a partir do ponto em que parou), cada uma ligada a um passo ACTIVE sem decisão. */
  private ingest(): void {
    if (this.breach) return;
    let text = "";
    try {
      if (!existsSync(this.logPath)) return;
      const fd = openSync(this.logPath, "r");
      try {
        const size = fstatSync(fd).size;
        if (size < this.offset) { this.set("o log do gate encolheu durante a execução"); return; }
        if (size > this.offset) {
          const buf = Buffer.alloc(size - this.offset);
          const n = readSync(fd, buf, 0, buf.length, this.offset);
          this.offset += n;
          text = buf.subarray(0, n).toString("utf8");
        }
      } finally { closeSync(fd); }
    } catch (e) { this.set(`log do gate ilegível (${(e as Error).message})`); return; }
    const parts = (this.partial + text).split("\n");
    this.partial = parts.pop() ?? "";
    for (const raw of parts) {
      if (!raw.trim()) continue;
      let e: { tool?: unknown; decision?: unknown; sub?: unknown; pathDigest?: unknown };
      try { e = JSON.parse(raw) as typeof e; } catch { this.set("linha ilegível no log do gate"); return; }
      if (e.sub === true || typeof e.tool !== "string") continue;
      const line: Line = { decision: String(e.decision), digests: Array.isArray(e.pathDigest) ? e.pathDigest.map(String) : [] };
      const waiting = [...this.steps.values()].filter((s) => s.tool === e.tool && s.state === "ACTIVE" && !s.line);
      const exact = line.digests.length ? waiting.find((s) => s.digests.join() === line.digests.join()) : undefined;
      const step = exact ?? waiting[0];
      if (step) step.line = line;
      else this.queue.set(e.tool, [...(this.queue.get(e.tool) ?? []), line]);
    }
  }

  /** Evento de passo de ferramenta do fluxo principal. */
  step(index: unknown, tool: string, state: unknown, params: unknown, error: string): void {
    if (this.breach) return;
    if (typeof index !== "number" || typeof state !== "string") { this.set(`evento de ${tool} sem índice ou estado`); return; }
    let s = this.steps.get(index);
    if (!s) {
      s = { tool, state: "ACTIVE", since: Date.now(), digests: this.digests(params), line: null };
      this.steps.set(index, s);
      const q = this.queue.get(tool);
      if (q?.length) s.line = this.take(q, s.digests) ?? null;
    }
    this.ingest();
    if (state === "ACTIVE" || this.breach) return;
    s.state = state;
    if (state === "DONE") {
      if (s.line?.decision !== "allow") this.set(`${tool} concluiu ${s.line ? "depois de negado" : "sem decisão"} do gate (o hook falhou e o agy liberou a ferramenta)`);
    } else if (!s.line && !NOT_RUN.test(error)) {
      this.set(`${tool} terminou em ${state} sem decisão do gate`);
    }
  }

  /** Vigia: passo ACTIVE sem decisão além da folga; final = o agy terminou e nada pode ficar sem decisão. */
  check(now: number, final = false): string | null {
    if (this.breach) return this.breach;
    this.ingest();
    for (const s of this.steps.values()) {
      if (s.state === "ACTIVE" && !s.line && (final || now - s.since > this.graceMs)) return this.set(`${s.tool} rodando sem decisão do gate${final ? " ao fim da execução" : ` há mais de ${this.graceMs / 1000} s`} (o hook falhou)`);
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
