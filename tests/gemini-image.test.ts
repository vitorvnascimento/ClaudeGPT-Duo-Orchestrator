// Imagem do executor Gemini: leitura do agy usage, busca do PNG gerado, colocação no alvo e memória da cota de imagem.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { findGeneratedImage, geminiImageQuotaOut, placeGeminiImage, geminiWeeklyExhausted, parseAgyUsage, placeImage, saveGeminiImageQuota } from "../src/orchestration/gemini-image.js";
import { Store } from "../src/state/store.js";
import { requiresSymlink } from "./helpers.js";

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
const tmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); dirs.push(d); return d; };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function png(tag = "a"): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write("IHDR", 4, "latin1"); ihdr.writeUInt32BE(16, 8); ihdr.writeUInt32BE(16, 12);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.from(tag)]);
}
const jpeg = (tag = "a") => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16), Buffer.from(tag)]);
const USAGE = "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-12T22:27:40Z\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\nClaude and GPT models\tWeekly Limit Remaining\t44%\t2026-12-15T22:18:03Z\n";

describe("agy usage", () => {
  it("weekly 0% is exhausted with reset", () => assert.deepEqual(geminiWeeklyExhausted(USAGE), { reset: "2026-12-12T22:27:40Z" }));
  it("5-hour disabled alone is not exhausted", () => assert.equal(geminiWeeklyExhausted(USAGE.replace("\t0%\t", "\t37%\t")), null));
  it("garbage or missing line is not exhausted", () => {
    assert.equal(geminiWeeklyExhausted("Error: sign in"), null);
    assert.equal(parseAgyUsage(""), null);
    assert.deepEqual(parseAgyUsage(USAGE), { weeklyRemaining: "0%", weeklyReset: "2026-12-12T22:27:40Z" });
  });
});

describe("findGeneratedImage", () => {
  function home() {
    const h = tmp("duo-img-home-");
    const brain = join(h, ".gemini", "antigravity-cli", "brain", "conv-1");
    mkdirSync(brain, { recursive: true });
    return { h, brain };
  }
  const since = Date.now() - 60_000;
  const old = (p: string) => utimesSync(p, new Date(since - 120_000), new Date(since - 120_000));
  it("finds the newest new PNG and counts candidates", () => {
    const { h, brain } = home();
    writeFileSync(join(brain, "a.png"), png("a"));
    writeFileSync(join(brain, "b.png"), png("b"));
    utimesSync(join(brain, "a.png"), new Date(since + 1000), new Date(since + 1000));
    writeFileSync(join(brain, "old.png"), png("o")); old(join(brain, "old.png"));
    const r = findGeneratedImage(h, since);
    assert.equal(r?.path, join(brain, "b.png"));
    assert.equal(r?.count, 2);
  });
  it("ignores images older than the attempt", () => {
    const { h, brain } = home();
    writeFileSync(join(brain, "old.png"), png()); old(join(brain, "old.png"));
    assert.equal(findGeneratedImage(h, since), null);
  });
  it("skips links, hard links, non-PNG and files over 64 MiB", () => {
    const { h, brain } = home();
    const outside = join(tmp("duo-img-out-"), "x.png");
    writeFileSync(outside, png());
    if (process.platform !== "win32") symlinkSync(outside, join(brain, "link.png"));
    linkSync(outside, join(brain, "hard.png"));
    writeFileSync(join(brain, "fake.png"), "not a png at all, just text");
    writeFileSync(join(brain, "big.png"), png()); truncateSync(join(brain, "big.png"), 64 * 1024 * 1024 + 1);
    assert.equal(findGeneratedImage(h, since), null);
  });
  it("brain folder that is a link yields null", requiresSymlink, () => {
    const h = tmp("duo-img-home-");
    const real = tmp("duo-img-real-");
    mkdirSync(join(real, "conv"), { recursive: true });
    writeFileSync(join(real, "conv", "a.png"), png());
    mkdirSync(join(h, ".gemini", "antigravity-cli"), { recursive: true });
    symlinkSync(real, join(h, ".gemini", "antigravity-cli", "brain"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(findGeneratedImage(h, since), null);
  });
  it("no brain folder yields null", () => assert.equal(findGeneratedImage(tmp("duo-img-home-"), since), null));
  it("finds a JPEG when asked for jpeg, and reports the other format when asked for png", () => {
    const { h, brain } = home();
    writeFileSync(join(brain, "robo_1.jpg"), jpeg());
    assert.deepEqual(findGeneratedImage(h, since, "jpeg"), { path: join(brain, "robo_1.jpg"), count: 1, total: 1 });
    assert.deepEqual(findGeneratedImage(h, since, "png"), { path: null, count: 0, total: 1, other: "jpeg" });
  });
  it("total counts new images of every format; a PNG plus a JPEG with one gate allow is a breach", () => {
    const { h, brain } = home();
    writeFileSync(join(brain, "a.png"), png("a"));
    writeFileSync(join(brain, "b.jpg"), jpeg());
    const r = findGeneratedImage(h, since, "jpeg");
    assert.equal(r?.count, 1);
    assert.equal(r?.total, 2);
    const wt = tmp("duo-img-wt-");
    const out = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: wt, targetRel: "logo.jpg", authorized: 1 });
    assert.equal(out.placed, false);
    assert.match(String(out.unauthorized), /2 imagem\(ns\) nova\(s\) para 1 liberação/);
    // nem o formato errado esconde a geração sem liberação
    const png2 = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: wt, targetRel: "logo.gif.png", authorized: 1 });
    assert.match(String(png2.unauthorized), /2 imagem/);
  });
});

describe("placeImage", () => {
  it("places a new image byte for byte", () => {
    const d = tmp("duo-img-wt-");
    writeFileSync(join(d, "src.png"), png("new"));
    mkdirSync(join(d, "assets"));
    const r = placeImage(join(d, "src.png"), join(d, "assets", "logo.png"));
    assert.deepEqual(readFileSync(join(d, "assets", "logo.png")), png("new"));
    assert.deepEqual(r, { sha256: sha(png("new")), bytes: png("new").length, replacedSha256: null });
  });
  it("replaces an existing regular image and reports the old hash", () => {
    const d = tmp("duo-img-wt-");
    writeFileSync(join(d, "src.png"), png("new"));
    writeFileSync(join(d, "logo.png"), png("old"));
    const r = placeImage(join(d, "src.png"), join(d, "logo.png"));
    assert.deepEqual(readFileSync(join(d, "logo.png")), png("new"));
    assert.equal(r.replacedSha256, sha(png("old")));
    assert.deepEqual(readFileSyncDir(d), ["logo.png", "src.png"]);
  });
  it("re-checks the source when placing: link, hard link or non-PNG source is refused", () => {
    const d = tmp("duo-img-wt-");
    writeFileSync(join(d, "real.png"), png("secret"));
    linkSync(join(d, "real.png"), join(d, "hard.png"));
    assert.throws(() => placeImage(join(d, "hard.png"), join(d, "out.png")), /origem/);
    writeFileSync(join(d, "text.png"), "not a png at all, just text");
    assert.throws(() => placeImage(join(d, "text.png"), join(d, "out.png")), /origem/);
    if (process.platform !== "win32") {
      symlinkSync(join(d, "real.png"), join(d, "link.png"));
      assert.throws(() => placeImage(join(d, "link.png"), join(d, "out.png")));
    }
    assert.equal(existsSync(join(d, "out.png")), false);
  });
  it("refuses to replace a hard-linked or link target", () => {
    const d = tmp("duo-img-wt-");
    writeFileSync(join(d, "src.png"), png("new"));
    writeFileSync(join(d, "other.png"), png("old"));
    linkSync(join(d, "other.png"), join(d, "hard.png"));
    assert.throws(() => placeImage(join(d, "src.png"), join(d, "hard.png")), /hard link/);
    assert.deepEqual(readFileSync(join(d, "other.png")), png("old"));
    if (process.platform !== "win32") {
      symlinkSync(join(d, "other.png"), join(d, "link.png"));
      assert.throws(() => placeImage(join(d, "src.png"), join(d, "link.png")), /link/);
      assert.deepEqual(readFileSync(join(d, "other.png")), png("old"));
    }
    mkdirSync(join(d, "dir.png"));
    assert.throws(() => placeImage(join(d, "src.png"), join(d, "dir.png")), /arquivo comum/);
  });
});

function readFileSyncDir(d: string): string[] {
  return readdirSync(d).sort();
}

describe("memória da cota de imagem", () => {
  it("image quota memory expires at reset and never touches quota-state.json", () => {
    const root = tmp("duo-img-store-");
    const store = new Store(root);
    mkdirSync(store.base, { recursive: true });
    const future = new Date(Date.now() + 3_600_000).toISOString();
    saveGeminiImageQuota(store, future);
    assert.equal(geminiImageQuotaOut(store), future);
    assert.equal(geminiImageQuotaOut(store, Date.parse(future) + 1), null);
    assert.ok(existsSync(join(store.base, "gemini-image-quota.json")));
    assert.equal(existsSync(join(store.base, "quota-state.json")), false);
  });
  it("unknown reset blocks for 6 hours", () => {
    const store = new Store(tmp("duo-img-store-"));
    mkdirSync(store.base, { recursive: true });
    saveGeminiImageQuota(store, null);
    assert.equal(geminiImageQuotaOut(store), "desconhecido");
    assert.equal(geminiImageQuotaOut(store, Date.now() + 6 * 3_600_000 + 1000), null);
  });
  it("no file means not out", () => assert.equal(geminiImageQuotaOut(new Store(tmp("duo-img-store-"))), null));
});

describe("placeGeminiImage (colocação e retomada)", () => {
  function wt() {
    const h = tmp("duo-img-home-"), w = tmp("duo-img-wt-");
    const brain = join(h, ".gemini", "antigravity-cli", "brain", "c1");
    mkdirSync(brain, { recursive: true });
    mkdirSync(join(w, "assets"));
    return { h, w, brain };
  }
  const since = Date.now() - 60_000;
  it("places the new image and clears pending", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "a.png"), png("a"));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png" });
    assert.equal(r.placed, true);
    assert.equal(r.image?.sha256, sha(png("a")));
    assert.equal(r.pending, undefined);
    assert.deepEqual(readFileSync(join(w, "assets", "logo.png")), png("a"));
  });
  it("placement failure keeps the generated image as pending, with a limitation", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "a.png"), png("a"));
    mkdirSync(join(w, "assets", "logo.png"));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png" });
    assert.equal(r.placed, false);
    assert.deepEqual(r.pending, { path: join(brain, "a.png"), sha256: sha(png("a")) });
    assert.ok(r.limitations.some((l) => l.startsWith("não foi possível colocar a imagem")), JSON.stringify(r.limitations));
  });
  it("resume reuses the pending image from the earlier attempt when no new image exists", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "a.png"), png("a"));
    utimesSync(join(brain, "a.png"), new Date(since - 120_000), new Date(since - 120_000));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png", prior: { pending: { path: join(brain, "a.png"), sha256: sha(png("a")) } } });
    assert.equal(r.placed, true);
    assert.deepEqual(readFileSync(join(w, "assets", "logo.png")), png("a"));
  });
  it("resume never reuses a pending image whose bytes changed", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "a.png"), png("swapped"));
    utimesSync(join(brain, "a.png"), new Date(since - 120_000), new Date(since - 120_000));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png", prior: { pending: { path: join(brain, "a.png"), sha256: sha(png("a")) } } });
    assert.equal(r.placed, false);
    assert.ok(r.limitations.some((l) => l.includes("o agy não gerou imagem")));
  });
  it("jpg target places the JPEG; png target with only a JPEG says to use .jpg", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "robo_1.jpg"), jpeg("r"));
    const ok = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/robo.jpg" });
    assert.equal(ok.placed, true);
    assert.deepEqual(readFileSync(join(w, "assets", "robo.jpg")), jpeg("r"));
    const bad = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/robo.png" });
    assert.equal(bad.placed, false);
    assert.ok(bad.limitations.some((l) => l.includes("delegue de novo com o alvo em .jpg")), JSON.stringify(bad.limitations));
    assert.ok(!existsSync(join(w, "assets", "robo.png")));
  });
  it("a newer PNG counts toward gate allows but the latest JPEG is used for .jpg", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(brain, "old.jpg"), jpeg("old"));
    utimesSync(join(brain, "old.jpg"), new Date(since + 1000), new Date(since + 1000));
    writeFileSync(join(brain, "new.png"), png("new"));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.jpg", authorized: 2 });
    assert.equal(r.image?.candidates, 2);
    assert.deepEqual(readFileSync(join(w, "assets/logo.jpg")), jpeg("old"));
    assert.ok(r.limitations.includes("o agy gerou 2 imagens; usada a mais recente em JPEG"), JSON.stringify(r.limitations));
  });
  it("placeImage refuses bytes that differ from the expected pending digest", () => {
    const { w, brain } = wt();
    writeFileSync(join(brain, "p.png"), png("changed"));
    assert.throws(() => placeImage(join(brain, "p.png"), join(w, "assets", "logo.png"), "png", sha(png("original"))), /mudou antes da colocação/);
    assert.ok(!existsSync(join(w, "assets", "logo.png")));
  });
  it("a failed scan of the private HOME fails closed and reuses nothing", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const { h, w, brain } = wt();
    writeFileSync(join(w, "assets", "logo.png"), png("old"));
    const locked = join(brain, "..", "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png", prior: { placedSha256: sha(png("old")) }, authorized: 1 });
      assert.equal(r.placed, false);
      assert.match(r.unauthorized ?? "", /falha ao procurar imagens novas/);
    } finally { chmodSync(locked, 0o700); }
  });
  it("an unreadable new file fails closed and reuses nothing", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    const { h, w, brain } = wt();
    writeFileSync(join(w, "assets", "logo.png"), png("old"));
    const f = join(brain, "new.jpg");
    writeFileSync(f, jpeg("new"));
    chmodSync(f, 0o000);
    try {
      const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png", prior: { placedSha256: sha(png("old")) }, authorized: 1 });
      assert.equal(r.placed, false);
      assert.match(r.unauthorized ?? "", /falha ao procurar imagens novas/);
    } finally { chmodSync(f, 0o600); }
  });
  it("format mismatch on resume never reuses the pending or already placed image", () => {
    const { h, w, brain } = wt();
    writeFileSync(join(w, "assets", "robo.jpg"), jpeg("old"));
    writeFileSync(join(brain, "new.png"), png("new"));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/robo.jpg",
      prior: { placedSha256: sha(jpeg("old")), pending: { path: join(w, "assets", "robo.jpg"), sha256: sha(jpeg("old")) } } });
    assert.equal(r.placed, false);
    assert.match(String(r.formatMismatch), /delegue de novo com o alvo em \.png/);
  });
  it("placeImage refuses a source whose format differs from the requested one", () => {
    const d = tmp("duo-img-fmt-");
    writeFileSync(join(d, "src.jpg"), jpeg());
    assert.throws(() => placeImage(join(d, "src.jpg"), join(d, "out.png")), /origem da imagem não é PNG/);
  });
  it("resume with the image already placed counts it as placed", () => {
    const { h, w } = wt();
    writeFileSync(join(w, "assets", "logo.png"), png("a"));
    const r = placeGeminiImage({ privateHome: h, sinceMs: since, worktree: w, targetRel: "assets/logo.png", prior: { placedSha256: sha(png("a")) } });
    assert.equal(r.placed, true);
    assert.equal(r.image, undefined);
    assert.ok(!r.limitations.some((l) => l.includes("o agy não gerou imagem")));
  });
});
