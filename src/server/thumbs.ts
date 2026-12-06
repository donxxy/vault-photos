import { execFile } from "child_process";
import fsp from "fs/promises";
import path from "path";
import { promisify } from "util";
import sharp from "sharp";
import { db } from "./db";
import { safeJoin } from "./storage";
import { HeicToolMissing, heicPreview, heicThumbnail, isHeicPath } from "./heic";

const execFileAsync = promisify(execFile);

// Each sharp job uses one libvips thread; we cap how many jobs run at once instead.
// Weak NAS CPUs choke when several full-size photos are decoded in parallel.
sharp.concurrency(1);
sharp.cache(false);

const MAX_JOBS = Math.max(1, Number(process.env.THUMB_CONCURRENCY ?? 2));
let running = 0;
const waiting: (() => void)[] = [];
const inflight = new Map<string, Promise<boolean>>();
const failed = new Set<string>();
let warnedHeic = false;
const warnHeic = () => {
  if (warnedHeic) return;
  warnedHeic = true;
  console.warn("[volta] No HEIC decoder found, so iPhone HEIC photos have no thumbnails. Install it: sudo apt install libheif-examples");
};

async function acquire() {
  if (running < MAX_JOBS) { running++; return; }
  await new Promise<void>((resolve) => waiting.push(resolve)); // slot is handed over by release()
}
function release() {
  const next = waiting.shift();
  if (next) next(); else running--;
}

type ThumbSrc = { id: string; relPath: string; thumbRel: string; category?: string };

async function videoFrame(file: string) {
  for (const second of [1, 0]) {
    const { stdout } = await execFileAsync(process.env.FFMPEG_PATH || "ffmpeg", [
      "-nostdin", "-v", "error", "-ss", String(second), "-i", file,
      "-frames:v", "1", "-vf", "scale=640:640:force_original_aspect_ratio=decrease",
      "-an", "-sn", "-dn", "-f", "image2pipe", "-vcodec", "mjpeg", "-threads", "1", "pipe:1",
    ], { encoding: "buffer", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    if (stdout.length) return stdout;
  }
  throw new Error("FFmpeg could not extract a frame from the video");
}

async function make(m: ThumbSrc): Promise<boolean> {
  const out = safeJoin(m.thumbRel);
  if (await fsp.stat(out).then(() => true, () => false)) return true;
  await acquire();
  try {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const source = safeJoin(m.relPath);
    let buf: Buffer;
    try {
      const image = m.category === "VIDEO" ? await videoFrame(source) : source;
      buf = await sharp(image, { sequentialRead: true, failOn: "none" })
        .rotate()
        .resize({ height: 360, withoutEnlargement: true })
        .webp({ quality: 78, effort: 3 })
        .toBuffer();
    } catch (e) {
      if (m.category === "VIDEO" || !isHeicPath(m.relPath)) throw e;
      const heic = await heicThumbnail(source);
      buf = heic.webp;
      if (heic.width && heic.height)
        await db.media.update({ where: { id: m.id }, data: { width: heic.width, height: heic.height } }).catch(() => undefined);
    }
    const tmp = `${out}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, out); // atomic: readers never see a half-written thumbnail
    return true;
  } catch (e) {
    if (e instanceof HeicToolMissing) { warnHeic(); return false; }
    if (isHeicPath(m.relPath)) failed.add(m.id);
    // Unsupported media should not be retried on every grid render.
    await db.media.update({ where: { id: m.id }, data: { thumbRel: null } }).catch(() => undefined);
    return false;
  } finally {
    release();
  }
}

/** Generates a thumbnail at most once at a time per media item, through a small shared queue. */
export function ensureThumb(m: ThumbSrc) {
  if (failed.has(m.id)) return Promise.resolve(false);
  let p = inflight.get(m.id);
  if (!p) {
    p = make(m).then((ok) => { if (!ok && m.category === "VIDEO") failed.add(m.id); return ok; }).finally(() => inflight.delete(m.id));
    inflight.set(m.id, p);
  }
  return p;
}

type PreviewSrc = { id: string; relPath: string; previewRel: string };
const previewInflight = new Map<string, Promise<boolean>>();

/** Where the viewer preview of a HEIC photo is kept (next to the thumbnails). */
export const previewRelFor = (relPath: string, id: string) =>
  path.join(path.dirname(path.dirname(path.dirname(relPath))), ".thumbs", `${id}.preview.jpg`);

async function makePreview(m: PreviewSrc): Promise<boolean> {
  const out = safeJoin(m.previewRel);
  if (await fsp.stat(out).then(() => true, () => false)) return true;
  await acquire();
  try {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const buf = await heicPreview(safeJoin(m.relPath));
    const tmp = `${out}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, out);
    return true;
  } catch (e) {
    if (e instanceof HeicToolMissing) warnHeic();
    return false;
  } finally {
    release();
  }
}

/** Screen-size JPEG of a HEIC photo for the viewer, built once and shared by concurrent requests. */
export function ensurePreview(m: PreviewSrc) {
  let p = previewInflight.get(m.id);
  if (!p) {
    p = makePreview(m).finally(() => previewInflight.delete(m.id));
    previewInflight.set(m.id, p);
  }
  return p;
}
