import { beginStorageWrite } from "./storageWrites.js";
import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { normalizeStoragePath, renameOrCopyFile, safeMimeType, unlinkStoredFile } from "./storage.js";

const execFileAsync = promisify(execFile);

export type FfmpegStatus =
  | {
      available: true;
      command: string;
      version: string;
      previewAvailable: boolean;
    }
  | {
      available: false;
      command: string;
      reason: string;
    };

export function configuredFfmpegPath(env: NodeJS.ProcessEnv = process.env) {
  return env.FFMPEG_PATH?.trim() || "ffmpeg";
}

const ffmpegCommand = configuredFfmpegPath();
let ffmpegStatusPromise: Promise<FfmpegStatus> | undefined;

export async function probeFfmpeg(command = ffmpegCommand): Promise<FfmpegStatus> {
  try {
    const versionResult = await execFileAsync(command, ["-version"], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
    });
    const encoderResult = await execFileAsync(command, ["-hide_banner", "-encoders"], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
    const encoders = `${encoderResult.stdout}\n${encoderResult.stderr}`;
    return {
      available: true,
      command,
      version: versionResult.stdout.split("\n")[0]?.trim() || "FFmpeg",
      previewAvailable: /^\s*V\S*\s+libx264\s/m.test(encoders) && /^\s*A\S*\s+aac\s/m.test(encoders),
    };
  } catch (error) {
    return {
      available: false,
      command,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function getFfmpegStatus() {
  return (ffmpegStatusPromise ??= probeFfmpeg());
}

export const thumbnailMaxSide = 256;
const thumbnailWebpQuality = 65;
const previewMaxHeight = 720;

// Formats browsers report with an empty/generic MIME type, classified by extension.
const rawImageExtensions = new Set([
  "dng",
  "cr2",
  "cr3",
  "nef",
  "nrw",
  "arw",
  "srf",
  "sr2",
  "orf",
  "rw2",
  "raf",
  "pef",
  "srw",
  "raw",
  "heic",
  "heif",
  "avif",
  "tif",
  "tiff",
  "bmp",
  "jxl",
]);
const videoExtensions = new Set([
  "mp4",
  "mov",
  "m4v",
  "mkv",
  "webm",
  "avi",
  "3gp",
  "3g2",
  "wmv",
  "mts",
  "m2ts",
  "ts",
  "mpg",
  "mpeg",
  "flv",
]);

export function fileExtension(name: unknown) {
  const ext = path
    .extname(String(name || ""))
    .slice(1)
    .toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "";
}

export function classifyMedia(mimeType: string, extension: string): "photo" | "video" | null {
  if (mimeType.startsWith("video/") || videoExtensions.has(extension)) return "video";
  if (mimeType.startsWith("image/") || rawImageExtensions.has(extension)) return "photo";
  return null;
}

/* ---------- derivative queue ----------
 * sharp and ffmpeg are the only CPU-heavy work in the server; running them
 * unbounded inside request handlers lets a burst of uploads (or crafted
 * files) saturate the box. Every encode goes through this slot instead:
 * photos are awaited (thumbnail ready in the upload response, concurrency
 * still capped), video transcodes run detached so uploads return instantly.
 */

const DERIVATIVE_CONCURRENCY = 2;
let activeDerivatives = 0;
const derivativeWaiters: Array<() => void> = [];

export async function withDerivativeSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeDerivatives >= DERIVATIVE_CONCURRENCY) {
    // A waiter inherits the finisher's slot instead of taking its own: if the
    // count dropped here, a caller arriving between the release and the
    // waiter's continuation would see a free slot and the cap would be
    // exceeded — more ffmpeg jobs than cores, which is what this prevents.
    await new Promise<void>((resolve) => derivativeWaiters.push(resolve));
  } else {
    activeDerivatives += 1;
  }
  try {
    return await work();
  } finally {
    const next = derivativeWaiters.shift();
    if (next) next();
    else activeDerivatives -= 1;
  }
}

// Extract a poster frame with ffmpeg (videos, plus formats sharp can't read
// that ffmpeg can, e.g. HEIC). Tries 1s in first so video thumbs aren't a
// black frame, then falls back to the first frame for very short clips.
async function ffmpegThumbnail(inputPath: string, outputPath: string) {
  const status = await getFfmpegStatus();
  if (!status.available) return false;
  for (const seek of [["-ss", "1"], []]) {
    try {
      await execFileAsync(
        status.command,
        [
          ...seek,
          "-y",
          "-i",
          inputPath,
          "-frames:v",
          "1",
          "-vf",
          `scale=${thumbnailMaxSide}:${thumbnailMaxSide}:force_original_aspect_ratio=decrease`,
          outputPath,
        ],
        { timeout: 60000, windowsHide: true },
      );
      return true;
    } catch {
      await fsp.unlink(outputPath).catch(() => undefined);
    }
  }
  return false;
}

// 720p H.264/AAC playback proxy with faststart so streaming starts before the
// whole file arrives. Originals stay untouched for downloads.
export async function ffmpegPreview(inputPath: string, outputPath: string, driveSignal?: AbortSignal) {
  const status = await getFfmpegStatus();
  if (!status.available || !status.previewAvailable) return false;
  try {
    await execFileAsync(
      status.command,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        ...(driveSignal ? ["-protocol_whitelist", "file", "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2"] : []),
        "-i",
        inputPath,
        "-map",
        "0:V:0",
        "-map",
        "0:a:0?",
        "-vf",
        `scale=-2:max(2\\,min(${previewMaxHeight}\\,trunc(ih/2)*2))`,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-crf",
        "28",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        outputPath,
      ],
      { signal: driveSignal, timeout: (driveSignal ? 120 : 15) * 60 * 1000, windowsHide: true },
    );
    return true;
  } catch {
    await fsp.unlink(outputPath).catch(() => undefined);
    return false;
  }
}

export type DerivedMedia = {
  relativeThumb: string;
  relativePreview: string;
};

/**
 * Poster frame + 720p proxy for one already-stored video. Shared by the upload
 * path and the startup sweep: a detached transcode dies with the process, so
 * anything interrupted by a restart needs to be picked up again later.
 */
export async function videoDerivatives(opts: {
  originalPath: string;
  thumbsRoot: string;
  subdir: string;
  id: string;
}): Promise<DerivedMedia> {
  const relativeThumb = normalizeStoragePath(path.join(opts.subdir, `${opts.id}.webp`));
  const relativePreview = normalizeStoragePath(path.join(opts.subdir, `${opts.id}.mp4`));
  await fsp.mkdir(path.join(opts.thumbsRoot, opts.subdir), { recursive: true });
  return await withDerivativeSlot(async () => {
    const thumbOk = await ffmpegThumbnail(opts.originalPath, path.join(opts.thumbsRoot, relativeThumb));
    const previewOk = await ffmpegPreview(opts.originalPath, path.join(opts.thumbsRoot, relativePreview));
    return {
      relativeThumb: thumbOk ? relativeThumb : "",
      relativePreview: previewOk ? relativePreview : "",
    };
  });
}

export type IngestResult = {
  mediaType: "photo" | "video";
  ext: string;
  relativeOriginal: string;
  relativeThumb: string;
  relativePreview: string;
  width: number | null;
  height: number | null;
  /**
   * Present for videos: the caller inserts its DB row first, then starts the
   * detached transcode job; `onDone` persists the finished derivative paths.
   * Inserting first removes any race between the job and the row existing.
   */
  startDerivatives?: (onDone: (derived: DerivedMedia) => void) => void;
};

/**
 * Shared upload pipeline used by the user gallery and shared albums:
 * classifies the file, moves the multer temp file into originals (rename with
 * cross-device copy fallback), and generates derivatives through the bounded
 * queue — thumbnails inline for photos, poster + 720p preview detached for
 * videos. Never re-hashes — the caller owns the checksum so it can reject a
 * mismatch before this runs.
 */
export async function ingestUploadedMedia(opts: {
  tempPath: string;
  originalName: string;
  mimeType: string;
  id: string;
  originalsRoot: string;
  thumbsRoot: string;
  subdir: string;
}): Promise<IngestResult | { error: string }> {
  const mimeType = safeMimeType(opts.mimeType);
  const extension = fileExtension(opts.originalName);
  const mediaType = classifyMedia(mimeType, extension);
  if (!mediaType) {
    return { error: "Only image and video files belong in the gallery. Use Drive for other files." };
  }
  const ext = extension || (mimeType.split("/")[1] || "").replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin";
  await fsp.mkdir(path.join(opts.originalsRoot, opts.subdir), { recursive: true });
  await fsp.mkdir(path.join(opts.thumbsRoot, opts.subdir), { recursive: true });

  const relativeOriginal = normalizeStoragePath(path.join(opts.subdir, `${opts.id}.${ext}`));
  const originalPath = path.join(opts.originalsRoot, relativeOriginal);
  await renameOrCopyFile(opts.tempPath, originalPath);

  const thumbCandidate = normalizeStoragePath(path.join(opts.subdir, `${opts.id}.webp`));
  const thumbAbsolute = path.join(opts.thumbsRoot, thumbCandidate);
  const base = { mediaType, ext, relativeOriginal } as const;

  if (mediaType === "video") {
    // Transcoding can take minutes — return now, persist derivatives later.
    const startDerivatives = (onDone: (derived: DerivedMedia) => void) => {
      const release = beginStorageWrite();
      void videoDerivatives({
        originalPath,
        thumbsRoot: opts.thumbsRoot,
        subdir: opts.subdir,
        id: opts.id,
      })
        .then(onDone)
        .catch(() => undefined)
        .finally(release);
    };
    return { ...base, relativeThumb: "", relativePreview: "", width: null, height: null, startDerivatives };
  }

  // Photos: thumbnail and dimensions are best effort — sharp handles the
  // common web formats, ffmpeg covers HEIC; anything neither can decode
  // (most camera RAW) is stored without a thumbnail instead of rejected.
  return await withDerivativeSlot(async () => {
    let width: number | null = null;
    let height: number | null = null;
    let relativeThumb = "";
    try {
      const image = sharp(originalPath).rotate();
      const metadata = await image.metadata();
      width = metadata.width || null;
      height = metadata.height || null;
      await image
        .resize({ width: thumbnailMaxSide, height: thumbnailMaxSide, fit: "inside", withoutEnlargement: true })
        .webp({ quality: thumbnailWebpQuality })
        .toFile(thumbAbsolute);
      relativeThumb = thumbCandidate;
    } catch {
      relativeThumb = (await ffmpegThumbnail(originalPath, thumbAbsolute)) ? thumbCandidate : "";
    }
    return { ...base, relativeThumb, relativePreview: "", width, height };
  });
}

export type IngestWithDedupResult<TExisting> =
  | { kind: "unsupported"; error: string }
  | { kind: "duplicate"; existing: TExisting }
  | { kind: "created"; ingested: IngestResult };

/**
 * `ingestUploadedMedia` plus the checksum-dedup dance every upload route
 * repeats around it: skip ingest entirely if the checksum is already known,
 * ingest, then re-check (a second upload of the same new file can land
 * between the first check and the DB insert), and roll back the stored files
 * if `insertRow` throws. Shared by the gallery, owner-album, and
 * guest-contributor upload routes — they differ only in how they look up an
 * existing item and how they insert the row.
 */
export async function ingestWithDedup<TExisting>(opts: {
  tempPath: string;
  originalName: string;
  mimeType: string;
  id: string;
  originalsRoot: string;
  thumbsRoot: string;
  subdir: string;
  checksum: string;
  findExisting: (checksum: string) => TExisting | null | undefined;
  insertRow: (ingested: IngestResult) => void;
}): Promise<IngestWithDedupResult<TExisting>> {
  const known = opts.findExisting(opts.checksum);
  if (known) return { kind: "duplicate", existing: known };

  const ingested = await ingestUploadedMedia(opts);
  if ("error" in ingested) return { kind: "unsupported", error: ingested.error };

  const rollback = async () => {
    await unlinkStoredFile(opts.originalsRoot, ingested.relativeOriginal);
    if (ingested.relativeThumb) await unlinkStoredFile(opts.thumbsRoot, ingested.relativeThumb);
  };

  const raced = opts.findExisting(opts.checksum);
  if (raced) {
    await rollback();
    return { kind: "duplicate", existing: raced };
  }

  try {
    opts.insertRow(ingested);
  } catch (error) {
    await rollback();
    throw error;
  }
  return { kind: "created", ingested };
}
