// Imagem do executor Gemini (spec 2026-12-10): o agy salva a imagem do subagente image-generator no HOME privado da
// cadeia, nunca na worktree; a ponte acha o arquivo novo, coloca-o no alvo autorizado e lembra a cota de imagem.
// O formato segue a extensão do alvo (.png = PNG, .jpg/.jpeg = JPEG), sem conversão: o generate_image não deixa escolher o
// formato (agy 1.5.30 no macOS grava JPEG mesmo com ImageName .png, 12/12/2026).
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { readJson, renameWithRetry, writeJsonAtomic, type Store } from "../state/store.js";

const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const NO_RESET_TTL_MS = 6 * 60 * 60 * 1000;

/** Confere a assinatura binária de uma imagem e, quando possível, as dimensões. */
export function imageInfo(abs: string): { format: string; bytes: number; width: number | null; height: number | null } | null {
  let b: Buffer;
  try {
    b = readFileSync(abs);
  } catch {
    return null;
  }
  return imageInfoOf(b);
}

function imageInfoOf(b: Buffer): { format: string; bytes: number; width: number | null; height: number | null } | null {
  if (b.length < 16) return null;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { format: "png", bytes: b.length, width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { format: "jpeg", bytes: b.length, width: null, height: null };
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { format: "webp", bytes: b.length, width: null, height: null };
  if (b.subarray(0, 6).toString("latin1").startsWith("GIF8")) return { format: "gif", bytes: b.length, width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  return null;
}

/** Linha "Gemini Models<TAB>Weekly Limit Remaining<TAB><valor><TAB><reset>" do `agy usage`; null sem ela. */
export function parseAgyUsage(text: string): { weeklyRemaining: string; weeklyReset: string | null } | null {
  for (const line of text.split(/\r?\n/)) {
    const [group, label, value, reset] = line.split("\t").map((s) => s.trim());
    if (group === "Gemini Models" && label === "Weekly Limit Remaining" && value) return { weeklyRemaining: value, weeklyReset: reset || null };
  }
  return null;
}

/** Só a cota semanal zerada recusa: "disabled" na janela de 5 h não está provado como cota esgotada. */
export function geminiWeeklyExhausted(text: string): { reset: string | null } | null {
  const u = parseAgyUsage(text);
  return u?.weeklyRemaining === "0%" ? { reset: u.weeklyReset } : null;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export type GeminiImageFormat = "png" | "jpeg";
/** Formato exigido pela extensão do alvo; null para extensão não suportada. */
export function imageFormatForTarget(rel: string): GeminiImageFormat | null {
  return /\.png$/i.test(rel) ? "png" : /\.jpe?g$/i.test(rel) ? "jpeg" : null;
}
const FORMAT_LABEL: Record<GeminiImageFormat, string> = { png: "PNG (.png)", jpeg: "JPEG (.jpg)" };

/**
 * Imagem mais nova do formato pedido gerada nesta tentativa em <HOME>/.gemini/antigravity-cli/brain/<id>/; links e hard
 * links nunca contam. Sem imagem do formato pedido, `other` diz o formato da mais nova de outro formato (PNG/JPEG).
 * `total` conta toda imagem PNG/JPEG nova, de qualquer formato (cada uma é uma geração que precisa de liberação).
 */
export function findGeneratedImage(privateHome: string, sinceMs: number, format: GeminiImageFormat = "png"): { path: string; count: number; total: number } | { path: null; count: 0; total: number; other: GeminiImageFormat } | null {
  const brain = join(privateHome, ".gemini", "antigravity-cli", "brain");
  const found: { path: string; mtimeMs: number }[] = [];
  let other: { format: GeminiImageFormat; mtimeMs: number } | null = null;
  let total = 0;
  try {
    if (!lstatSync(brain).isDirectory()) return null;
    for (const id of readdirSync(brain)) {
      const dir = join(brain, id);
      if (!lstatSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        const st = lstatSync(p);
        if (!st.isFile() || st.nlink !== 1 || st.size > MAX_IMAGE_BYTES || st.mtimeMs < sinceMs) continue;
        const kind = imageInfo(p)?.format;
        if (kind === "png" || kind === "jpeg") total++;
        if (kind !== format) {
          if ((kind === "png" || kind === "jpeg") && (!other || st.mtimeMs > other.mtimeMs)) other = { format: kind, mtimeMs: st.mtimeMs };
          continue;
        }
        found.push({ path: p, mtimeMs: st.mtimeMs });
      }
    }
  } catch { return null; }
  if (!found.length) return other ? { path: null, count: 0, total, other: other.format } : null;
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { path: (found[0] as { path: string }).path, count: found.length, total };
}

/** Copia a imagem byte a byte para o alvo (novo ou substituído) por arquivo temporário na mesma pasta e rename. */
export function placeImage(src: string, targetAbs: string, format: GeminiImageFormat = "png", expectedSha256?: string): { sha256: string; bytes: number; replacedSha256: string | null } {
  let replacedSha256: string | null = null;
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(targetAbs); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (st) {
    if (st.isSymbolicLink()) throw new Error("o alvo é um link");
    if (!st.isFile()) throw new Error("o alvo existe e não é arquivo comum");
    if (st.nlink !== 1) throw new Error("o alvo tem hard link");
    if (st.size > MAX_IMAGE_BYTES) throw new Error("o alvo existente passa de 64 MiB");
    replacedSha256 = sha256(readFileSync(targetAbs));
  }
  const bytes = readSource(src, format);
  const digest = sha256(bytes);
  if (expectedSha256 && digest !== expectedSha256) throw new Error("a imagem pendente mudou antes da colocação");
  // A verificação anterior pode ter falhado depois do rename. Não regravar o alvo já conferido.
  if (expectedSha256 && replacedSha256 === digest) return { sha256: digest, bytes: bytes.length, replacedSha256: null };
  const tmp = join(dirname(targetAbs), `.duo-img-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, bytes, { flag: "wx" });
    renameWithRetry(tmp, targetAbs); // Windows: antivírus ou visualizador segurando o arquivo por um instante
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { sha256: digest, bytes: bytes.length, replacedSha256 };
}

/** Lê a origem pelo mesmo descritor que foi conferido: sem seguir link, arquivo comum sem hard link, do formato pedido, até 64 MiB. */
function readSource(src: string, format?: GeminiImageFormat): Buffer {
  // O_NOFOLLOW não existe no Windows; lá o lstat abaixo recusa o link (a corrida que sobra exige o agy vivo, e ele já saiu).
  const entry = lstatSync(src);
  if (entry.isSymbolicLink()) throw new Error("origem da imagem é um link");
  if (!entry.isFile()) throw new Error("origem da imagem não é arquivo comum isolado");
  const fd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_IMAGE_BYTES) throw new Error("origem da imagem não é arquivo comum isolado");
    const b = readFileSync(fd);
    if (format && imageInfoOf(b)?.format !== format) throw new Error(`origem da imagem não é ${format.toUpperCase()}`);
    return b;
  } finally {
    closeSync(fd);
  }
}

/** SHA-256 de um arquivo comum de até 64 MiB (sem seguir link); null em qualquer outro caso. */
function regularSha(p: string): string | null {
  try { return sha256(readSource(p)); } catch { return null; }
}

export type PendingImage = { path: string; sha256: string };
export function validPendingImage(pending: PendingImage): boolean {
  return !!pending.sha256 && regularSha(pending.path) === pending.sha256;
}

export type PlacedImage = { sha256: string; bytes: number; candidates: number; replacedSha256: string | null };

/**
 * Coloca a imagem do Gemini no alvo da worktree. Retomada: sem imagem nova, reusa a imagem pendente da tentativa anterior
 * (só se os bytes forem os mesmos) ou aceita o alvo que já tem a imagem colocada antes. Falha ao colocar não perde a
 * geração (que gastou cota): ela volta como pendente para a próxima tentativa.
 */
export function placeGeminiImage(o: { worktree: string; targetRel: string } & (
  | { pendingOnly: PendingImage; authorized?: never }
  | { privateHome: string; sinceMs: number; prior?: { pending?: PendingImage; placedSha256?: string }; authorized?: number }
)):
  { placed: boolean; image?: PlacedImage; placedSource?: PendingImage; pending?: PendingImage; formatMismatch?: string; unauthorized?: string; limitations: string[] } {
  const limitations: string[] = [];
  const abs = join(o.worktree, ...o.targetRel.split("/"));
  const format = imageFormatForTarget(o.targetRel);
  if (!format) return { placed: false, limitations: ["o alvo da imagem precisa terminar em .png, .jpg ou .jpeg"] };
  // Sem execução, só os bytes já autorizados podem entrar, independentemente do mtime no HOME.
  const found = "pendingOnly" in o ? null : findGeneratedImage(o.privateHome, o.sinceMs, format);
  const candidates = found?.total ?? 1;
  // Cada imagem nova (de qualquer formato) precisa da própria liberação do gate (generate_image do subagente): sobra de
  // imagem = geração que passou sem o gate decidir (hook falhou aberto); nenhuma é colocada. Vem antes do formato.
  if (found && o.authorized !== undefined && found.total > o.authorized) {
    const msg = `contenção do Gemini quebrada: ${found.total} imagem(ns) nova(s) para ${o.authorized} liberação(ões) do gate para generate_image; resultado não integrado`;
    return { placed: false, unauthorized: msg, limitations: [msg] };
  }
  // Formato errado nesta tentativa: falha já, sem reusar imagem pendente ou colocada antes (seria resultado velho).
  if (found?.path === null) {
    const msg = `o agy gerou ${FORMAT_LABEL[found.other]}, mas o alvo pede ${FORMAT_LABEL[format]}; o agy não deixa escolher o formato: delegue de novo com o alvo em ${found.other === "jpeg" ? ".jpg" : ".png"}`;
    return { placed: false, formatMismatch: msg, limitations: [msg] };
  }
  if (found && found.total > 1) limitations.push(`o agy gerou ${found.total} imagens; usada a mais recente em ${format.toUpperCase()}`);
  const prior = "pendingOnly" in o ? { pending: o.pendingOnly } : o.prior;
  const reuse = !found && prior?.pending && ("pendingOnly" in o || validPendingImage(prior.pending)) ? prior.pending : undefined;
  const source = found?.path ?? reuse?.path;
  if (reuse) limitations.push("usada a imagem da tentativa anterior, sem nova geração");
  if (!source) {
    if (prior?.placedSha256 && regularSha(abs) === prior.placedSha256) return { placed: true, limitations: ["imagem já colocada na tentativa anterior"] };
    return { placed: false, limitations: [...limitations, `o agy não gerou imagem (nenhum ${format.toUpperCase()} novo no HOME privado)`] };
  }
  const shaNow = reuse?.sha256 ?? regularSha(source);
  const pending = shaNow ? { path: source, sha256: shaNow } : undefined;
  try {
    const parent = relative(realpathSync(o.worktree), realpathSync(dirname(abs)));
    if (parent.startsWith("..") || isAbsolute(parent)) throw new Error("a pasta do alvo saiu da worktree");
    const r = placeImage(source, abs, format, reuse?.sha256);
    return { placed: true, image: { ...r, candidates }, placedSource: { path: source, sha256: r.sha256 }, limitations };
  } catch (e) {
    return { placed: false, ...(pending ? { pending } : {}), limitations: [...limitations, `não foi possível colocar a imagem: ${(e as Error).message}`] };
  }
}

// Arquivo próprio (nunca o quota-state.json): a cota de imagem não tira o gemini das tarefas sem imagem.
const quotaFile = (store: Store) => join(store.base, "gemini-image-quota.json");

export function saveGeminiImageQuota(store: Store, resetsAt: string | null): void {
  writeJsonAtomic(quotaFile(store), { resetsAt, observedAt: new Date().toISOString() });
}

/** Reset (ou "desconhecido") enquanto a cota semanal de imagem do Gemini está esgotada; null fora disso. */
export function geminiImageQuotaOut(store: Store, now = Date.now()): string | null {
  const s = readJson<{ resetsAt?: unknown; observedAt?: unknown }>(quotaFile(store));
  if (!s) return null;
  const reset = typeof s.resetsAt === "string" ? Date.parse(s.resetsAt) : NaN;
  if (Number.isFinite(reset)) return now < reset ? (s.resetsAt as string) : null;
  const seen = typeof s.observedAt === "string" ? Date.parse(s.observedAt) : NaN;
  return Number.isFinite(seen) && now - seen < NO_RESET_TTL_MS ? "desconhecido" : null;
}
