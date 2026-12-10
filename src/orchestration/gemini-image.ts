// Imagem do executor Gemini (spec 2026-12-10): o agy salva o PNG do subagente image-generator no HOME privado da
// cadeia, nunca na worktree; a ponte acha o arquivo novo, coloca-o no alvo autorizado e lembra a cota de imagem.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readJson, writeJsonAtomic, type Store } from "../state/store.js";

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

/** PNG mais novo gerado nesta tentativa em <HOME>/.gemini/antigravity-cli/brain/<id>/; links e hard links nunca contam. */
export function findGeneratedImage(privateHome: string, sinceMs: number): { path: string; count: number } | null {
  const brain = join(privateHome, ".gemini", "antigravity-cli", "brain");
  const found: { path: string; mtimeMs: number }[] = [];
  try {
    if (!lstatSync(brain).isDirectory()) return null;
    for (const id of readdirSync(brain)) {
      const dir = join(brain, id);
      if (!lstatSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        const st = lstatSync(p);
        if (!st.isFile() || st.nlink !== 1 || st.size > MAX_IMAGE_BYTES || st.mtimeMs < sinceMs) continue;
        if (imageInfo(p)?.format !== "png") continue;
        found.push({ path: p, mtimeMs: st.mtimeMs });
      }
    }
  } catch { return null; }
  if (!found.length) return null;
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { path: (found[0] as { path: string }).path, count: found.length };
}

/** Copia a imagem byte a byte para o alvo (novo ou substituído) por arquivo temporário na mesma pasta e rename. */
export function placeImage(src: string, targetAbs: string): { sha256: string; bytes: number; replacedSha256: string | null } {
  let replacedSha256: string | null = null;
  let st: ReturnType<typeof lstatSync> | null = null;
  try { st = lstatSync(targetAbs); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (st) {
    if (st.isSymbolicLink()) throw new Error("o alvo é um link");
    if (!st.isFile()) throw new Error("o alvo existe e não é arquivo comum");
    if (st.nlink !== 1) throw new Error("o alvo tem hard link");
    replacedSha256 = sha256(readFileSync(targetAbs));
  }
  const bytes = readSource(src);
  const tmp = join(dirname(targetAbs), `.duo-img-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, bytes, { flag: "wx" });
    renameSync(tmp, targetAbs);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { sha256: sha256(bytes), bytes: bytes.length, replacedSha256 };
}

/** Lê a origem pelo mesmo descritor que foi conferido: sem seguir link, arquivo comum sem hard link, PNG, até 64 MiB. */
function readSource(src: string): Buffer {
  // O_NOFOLLOW não existe no Windows; lá o lstat abaixo recusa o link (a corrida que sobra exige o agy vivo, e ele já saiu).
  if (lstatSync(src).isSymbolicLink()) throw new Error("origem da imagem é um link");
  const fd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_IMAGE_BYTES) throw new Error("origem da imagem não é arquivo comum isolado");
    const b = readFileSync(fd);
    if (imageInfoOf(b)?.format !== "png") throw new Error("origem da imagem não é PNG");
    return b;
  } finally {
    closeSync(fd);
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
