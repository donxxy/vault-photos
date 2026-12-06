import { execFile } from "child_process";
import fsp from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import sharp from "sharp";

const run = promisify(execFile);
// Decoder for iPhone photos: `sudo apt install libheif-examples` (newer versions call the tool heif-dec).
const TOOLS = [process.env.HEIF_CONVERT_PATH, "heif-convert", "heif-dec"].filter((t): t is string => !!t);

/** The HEIC decoder is not installed (sudo apt install libheif-examples). */
export class HeicToolMissing extends Error {}
export const isHeicPath = (p: string) => /\.(heic|heif)$/i.test(p);

/** Full-size, upright JPEG of a HEIC/HEIF photo. libheif applies the rotation itself, so the result needs no further rotating. */
export async function heicToJpeg(src: string): Promise<Buffer> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "volta-heic-"));
  try {
    const out = path.join(dir, "out.jpg");
    let missing = 0;
    let decoded = false;
    for (const tool of TOOLS) {
      try {
        await run(tool, ["-q", "90", src, out], { timeout: 60_000 });
        decoded = true;
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== "ENOENT") throw e;
        missing++;
      }
    }
    if (!decoded && missing === TOOLS.length) throw new HeicToolMissing();
    // A file holding several images (burst, depth map) is written as out-1.jpg, out-2.jpg: use the first.
    const names = (await fsp.readdir(dir)).filter((n) => n.endsWith(".jpg")).sort();
    const pick = names.includes("out.jpg") ? "out.jpg" : names[0];
    if (!pick) throw new Error("HEIC decoder wrote no image");
    return await fsp.readFile(path.join(dir, pick));
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** Grid thumbnail (360 px tall WebP) plus the photo's real size. */
export async function heicThumbnail(src: string) {
  const jpeg = await heicToJpeg(src);
  const meta = await sharp(jpeg, { failOn: "none" }).metadata();
  const webp = await sharp(jpeg, { failOn: "none" }).resize({ height: 360, withoutEnlargement: true }).webp({ quality: 78, effort: 3 }).toBuffer();
  return { webp, width: meta.width ?? null, height: meta.height ?? null };
}

/** Screen-size JPEG (max 2560 px) for the photo viewer, so every browser can show an iPhone photo. */
export async function heicPreview(src: string) {
  return sharp(await heicToJpeg(src), { failOn: "none" })
    .resize({ width: 2560, height: 2560, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
}
