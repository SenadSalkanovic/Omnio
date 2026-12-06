// Content search: turning a photo and a search phrase into comparable vectors.
//
// One CLIP model does the heavy lifting for everything the user can describe in
// words — cats, beaches, birthday cakes, whatever — because image and text land
// in the same 512-d space and a dot product ranks them. There is no tag list,
// no per-category classifier, and nothing to retrain when someone searches for
// a thing we never thought of.
//
// The text side is deliberately NOT OpenAI's English tower. It is a distilled
// multilingual encoder trained to reproduce that tower's output, so "mačka",
// "muca" and "cat" all point at the same photos. That matters here: the app
// ships in en, sl and hr.
//
// This file stays free of any database import on purpose — ml.check.ts imports
// it to test the maths, and pulling in db.js would open SQLite as a side effect
// of running the checks.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import type * as ort from "onnxruntime-node";
import sharp, { type Sharp } from "sharp";
import { modelsRoot } from "./config.js";

export const EMBEDDING_DIMS = 512;
export const loadOnnx = () => import("onnxruntime-node");
const CLIP_INPUT_SIZE = 224;
// From the model's own preprocessor_config.json. Wrong constants here do not
// crash, they just quietly make every score meaningless — hence no magic
// numbers inline.
const CLIP_IMAGE_MEAN = [0.48145466, 0.4578275, 0.40821073];
const CLIP_IMAGE_STD = [0.26862954, 0.26130258, 0.27577711];

const modelFiles = {
  vision: path.join(modelsRoot, "clip-vision", "model.onnx"),
  text: path.join(modelsRoot, "clip-text", "model.onnx"),
  tokenizer: path.join(modelsRoot, "clip-text", "tokenizer.json"),
  tokenizerConfig: path.join(modelsRoot, "clip-text", "tokenizer_config.json"),
  dense: path.join(modelsRoot, "clip-text", "dense.safetensors"),
};

/**
 * Whether content search can run at all. `npm run models:fetch` is what makes
 * this true; until then the indexer never starts and search falls back to
 * matching filenames, exactly as the app behaved before this feature.
 */
export function modelsAvailable() {
  return Object.values(modelFiles).every((file) => fs.existsSync(file));
}

// ONNX sessions cost a second or two to build and hundreds of MB to hold, so
// they are created once, lazily, and only if something actually asks.
// ponytail: one session per model, no pooling — inference is serialized by the
// indexer anyway, and search runs one short text encode at a time.
export const sessionOptions: ort.InferenceSession.SessionOptions = {
  // The models are shipped as-is by upstream and log a wall of "initializer
  // appears in graph inputs" warnings at load. They are harmless and would
  // bury real errors in the server log.
  logSeverityLevel: 3,
  // Leaves headroom for the sharp and ffmpeg work happening alongside.
  intraOpNumThreads: 2,
};

let visionSession: Promise<ort.InferenceSession> | null = null;
let textSession: Promise<ort.InferenceSession> | null = null;
let tokenizer: Tokenizer | null = null;
let denseWeight: Float32Array | null = null;

function vision() {
  visionSession ||= loadOnnx().then(({ InferenceSession }) =>
    InferenceSession.create(modelFiles.vision, sessionOptions),
  );
  return visionSession;
}

function text() {
  textSession ||= loadOnnx().then(({ InferenceSession }) => InferenceSession.create(modelFiles.text, sessionOptions));
  return textSession;
}

/* ---------- safetensors ---------- */

/**
 * Reads one tensor out of a .safetensors file: an 8-byte little-endian header
 * length, that many bytes of JSON, then the raw tensor data.
 *
 * We need this for exactly one tensor. The full format has dtypes we will never
 * see here, so only float32 is handled — anything else throws rather than
 * silently reinterpreting the bytes.
 */
export function readSafetensor(buffer: Buffer, name: string) {
  const headerLength = Number(buffer.readBigUInt64LE(0));
  const header = JSON.parse(buffer.subarray(8, 8 + headerLength).toString("utf8"));
  const entry = header[name];
  if (!entry) throw new Error(`safetensors: no tensor named ${name}`);
  if (entry.dtype !== "F32") throw new Error(`safetensors: ${name} is ${entry.dtype}, expected F32`);
  const [start, end] = entry.data_offsets;
  const base = 8 + headerLength;
  const expected = entry.shape.reduce((a: number, b: number) => a * b, 1) * 4;
  if (end - start !== expected) {
    throw new Error(`safetensors: ${name} is ${end - start} bytes, expected ${expected} for shape ${entry.shape}`);
  }
  // .slice() copies — the view must not alias a Buffer that may be pooled.
  const data = new Float32Array(buffer.buffer.slice(buffer.byteOffset + base + start, buffer.byteOffset + base + end));
  return { shape: entry.shape as number[], data };
}

/* ---------- vector maths ---------- */

/** In place, and returns the same array. A zero vector is left alone. */
export function normalize(vector: Float32Array) {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  const length = Math.sqrt(sum);
  if (length > 0) {
    for (let i = 0; i < vector.length; i += 1) vector[i] /= length;
  }
  return vector;
}

export function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/**
 * Averages token states, counting only real tokens. Padding is all zeros in the
 * mask but not in the hidden states, so dividing by the full length instead of
 * the true token count drags every short query toward the same vector — the
 * classic silent bug in this step.
 */
export function meanPool(hidden: Float32Array, mask: number[], tokens: number, width: number) {
  const pooled = new Float32Array(width);
  let counted = 0;
  for (let t = 0; t < tokens; t += 1) {
    if (!mask[t]) continue;
    counted += 1;
    const offset = t * width;
    for (let i = 0; i < width; i += 1) pooled[i] += hidden[offset + i];
  }
  if (counted > 0) {
    for (let i = 0; i < width; i += 1) pooled[i] /= counted;
  }
  return pooled;
}

/**
 * The 768 -> 512 projection the ONNX export leaves out. The published export is
 * the DistilBERT backbone alone; the sentence-transformers model then applies
 * mean pooling and this Dense layer, and without it the text vectors are in a
 * different space from the image vectors and every search returns noise.
 *
 * `weight` is row-major [out, in] and has no bias (verified against the shipped
 * file: 512*768*4 bytes exactly).
 */
export function denseProject(pooled: Float32Array, weight: Float32Array, outputDims = EMBEDDING_DIMS) {
  const inputDims = pooled.length;
  const projected = new Float32Array(outputDims);
  for (let o = 0; o < outputDims; o += 1) {
    let sum = 0;
    const row = o * inputDims;
    for (let i = 0; i < inputDims; i += 1) sum += weight[row + i] * pooled[i];
    projected[o] = sum;
  }
  return projected;
}

/* ---------- the working image ---------- */

/**
 * The size everything is indexed at. CLIP only needs 224 and the face detector
 * 640, but both are fed from one decode of the original, and 1024 leaves the
 * detector enough detail to find faces in a group photo.
 */
export const INDEX_IMAGE_SIZE = 1024;

/**
 * Decodes a stored file once, at the size the indexer works in.
 *
 * Face boxes are recorded in THIS coordinate space, so the crop endpoint has to
 * reproduce the same pipeline to make sense of them — hence a single function
 * rather than the same three sharp calls written out twice. Changing the resize
 * here invalidates every stored box.
 */
export async function workingImage(sourcePath: string | Buffer) {
  // failOn "none" so a slightly truncated file still yields the pixels it has;
  // a photo that will not decode at all is handled by the caller.
  return await sharp(sourcePath, { failOn: "none" })
    // Honours the EXIF orientation flag, so a portrait phone photo is not
    // indexed (and face-cropped) on its side.
    .rotate()
    .resize(INDEX_IMAGE_SIZE, INDEX_IMAGE_SIZE, { fit: "inside", withoutEnlargement: true })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/** Re-wraps already-decoded pixels. Costs nothing — there is no image to parse. */
export function fromRawPixels(data: Buffer, width: number, height: number) {
  return sharp(data, { raw: { width, height, channels: 3 } });
}

/* ---------- embedding ---------- */

/**
 * CLIP's own preprocessing, done with the sharp we already depend on: resize the
 * short edge to 224 and centre-crop (that is what `fit: cover` is), drop alpha,
 * then scale to 0..1 and standardise per channel into NCHW.
 */
async function clipPixels(image: Sharp) {
  const { data } = await image
    .resize(CLIP_INPUT_SIZE, CLIP_INPUT_SIZE, { fit: "cover", position: "centre", kernel: "cubic" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = CLIP_INPUT_SIZE * CLIP_INPUT_SIZE;
  const tensor = new Float32Array(3 * pixels);
  for (let p = 0; p < pixels; p += 1) {
    for (let c = 0; c < 3; c += 1) {
      tensor[c * pixels + p] = (data[p * 3 + c] / 255 - CLIP_IMAGE_MEAN[c]) / CLIP_IMAGE_STD[c];
    }
  }
  return tensor;
}

/** 512-d unit vector for one image. `image` is consumed. */
export async function embedImage(image: Sharp) {
  const session = await vision();
  const { Tensor } = await loadOnnx();
  const pixels = await clipPixels(image);
  const output = await session.run({
    pixel_values: new Tensor("float32", pixels, [1, 3, CLIP_INPUT_SIZE, CLIP_INPUT_SIZE]),
  });
  return normalize(Float32Array.from(output.image_embeds.data as Float32Array));
}

/** 512-d unit vector for a search phrase, in any of the model's 50+ languages. */
export async function embedText(phrase: string) {
  const session = await text();
  const { Tensor } = await loadOnnx();
  if (!tokenizer) {
    const [tokenizerJson, tokenizerConfig] = await Promise.all([
      fsp.readFile(modelFiles.tokenizer, "utf8"),
      fsp.readFile(modelFiles.tokenizerConfig, "utf8"),
    ]);
    tokenizer = new Tokenizer(JSON.parse(tokenizerJson), JSON.parse(tokenizerConfig));
  }
  if (!denseWeight) {
    denseWeight = readSafetensor(await fsp.readFile(modelFiles.dense), "linear.weight").data;
  }

  const encoded = tokenizer.encode(phrase);
  const tokens = encoded.ids.length;
  const output = await session.run({
    input_ids: new Tensor("int64", BigInt64Array.from(encoded.ids, BigInt), [1, tokens]),
    attention_mask: new Tensor("int64", BigInt64Array.from(encoded.attention_mask, BigInt), [1, tokens]),
  });

  const hidden = output.last_hidden_state;
  const width = hidden.dims[2] as number;
  const pooled = meanPool(hidden.data as Float32Array, encoded.attention_mask, tokens, width);
  return normalize(denseProject(pooled, denseWeight));
}

/* ---------- the searchable set ---------- */

export type Scored = { id: string; score: number };

/* Where to cut a result list.
 *
 * Nothing here decides whether a query has any answer, because nothing can.
 * Measured over ~1000 real photos, CLIP's raw cosines are compressed into a
 * narrow band — a true match scores 0.23–0.33, and a query for something the
 * library certainly does not contain still tops out at 0.25–0.27. "astronaut
 * on the moon" outscores "dog" on a library with dogs and no astronauts. An
 * absolute cutoff cannot separate those, and neither can the top score
 * expressed in standard deviations: real queries measured 2.8–4.5 sigma,
 * nonsense 2.6–3.6.
 *
 * What does differ is how MANY photos stand out. A real query lifts a cluster
 * of them clear of the pack; a query with no answer lifts one or two flukes.
 * So the cut is per-photo, not per-query: keep the photos that are unusually
 * good matches relative to this library's own distribution.
 *
 * Being relative to the distribution is also what makes it scale — a fixed
 * fraction of the best score returns ten times as many photos when the library
 * grows ten times, and this does not.
 */

// Absolute sanity floor. Its job is to drop the unrelated, not to judge
// relevance — it sits below every genuine hit observed.
export const SEMANTIC_FLOOR = 0.18;

// How many standard deviations above the library mean a photo must score to be
// worth showing. 2.5 was measured to give useful page sizes: roughly 5–30 hits
// for a query the library can answer, and 1–8 for one it cannot.
//
// This is the knob to turn on a real library: lower it if searches feel like
// they are missing photos, raise it if they feel padded.
export const SEMANTIC_STANDOUT = 2.5;

// Below this many photos the mean and deviation are too noisy to threshold on,
// so a small library just gets its best matches ranked.
const MIN_FOR_STANDOUT = 20;

/**
 * Every indexed vector for one user, held in memory and scanned linearly.
 *
 * A brute-force scan sounds wrong until you count: 50 000 photos is 50 MB and
 * about 20 ms per query, on a box that is already running ffmpeg. An index
 * would cost a native dependency to build per platform and save nothing a
 * person would notice.
 *
 * ponytail: linear scan over float32. int8 quantization cuts memory 4x, and
 * sqlite-vec is the real index — reach for either only when a library actually
 * outgrows RAM.
 */
export class VectorSet {
  private ids: string[] = [];
  private vectors: Float32Array[] = [];
  private positions = new Map<string, number>();

  get size() {
    return this.ids.length;
  }

  /**
   * Re-adding an id overwrites in place, so a re-index cannot duplicate a photo.
   *
   * All-zero vectors are refused. The indexer writes one as a tombstone for a
   * file it could not decode, and such a photo can never match anything — but
   * left in the set it still counts toward the mean and deviation the standout
   * cut is measured against. Fifteen of them among 1300 real photos measurably
   * widened the deviation and pushed the cut above the best genuine match,
   * which returned nothing at all for every query. Rejecting them here is the
   * one place that cannot be forgotten by a future caller.
   */
  set(id: string, vector: Float32Array) {
    if (vector.every((value) => value === 0)) {
      this.delete(id);
      return;
    }
    const at = this.positions.get(id);
    if (at === undefined) {
      this.positions.set(id, this.ids.length);
      this.ids.push(id);
      this.vectors.push(vector);
      return;
    }
    this.vectors[at] = vector;
  }

  /** Swap-with-last removal keeps deletion O(1) without leaving holes to skip. */
  delete(id: string) {
    const at = this.positions.get(id);
    if (at === undefined) return;
    const lastIndex = this.ids.length - 1;
    const lastId = this.ids[lastIndex];
    this.ids[at] = lastId;
    this.vectors[at] = this.vectors[lastIndex];
    this.positions.set(lastId, at);
    this.ids.pop();
    this.vectors.pop();
    this.positions.delete(id);
  }

  /**
   * The photos that stand out for this query, strongest first.
   *
   * The scan has to touch every vector anyway, so the mean and deviation it
   * needs to judge "stands out" cost nothing beyond the loop already running.
   */
  search(query: Float32Array, limit: number, floor = SEMANTIC_FLOOR, standout = SEMANTIC_STANDOUT): Scored[] {
    if (!this.ids.length) return [];

    const scores = new Float64Array(this.ids.length);
    let total = 0;
    for (let i = 0; i < this.ids.length; i += 1) {
      scores[i] = dot(query, this.vectors[i]);
      total += scores[i];
    }
    const mean = total / scores.length;
    let variance = 0;
    for (let i = 0; i < scores.length; i += 1) variance += (scores[i] - mean) ** 2;
    const deviation = Math.sqrt(variance / scores.length);

    // A library too small — or one where every photo scores alike — has no
    // meaningful spread to measure against, so fall back to ranking alone.
    const useStandout = scores.length >= MIN_FOR_STANDOUT && deviation > 0;
    const cutoff = useStandout ? Math.max(floor, mean + standout * deviation) : floor;

    const hits: Scored[] = [];
    for (let i = 0; i < scores.length; i += 1) {
      if (scores[i] >= cutoff) hits.push({ id: this.ids[i], score: scores[i] });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}

/* ---------- screenshots ---------- */

/**
 * Screenshots need no model. A camera writes an EXIF block; a screen capture
 * does not, and is usually a PNG. Together with the filename every platform
 * already uses, that is the whole classifier.
 *
 * Kept conservative on purpose — a photo wrongly called a screenshot disappears
 * from a search someone expected it in, which is worse than missing one.
 */
export function isScreenshot(item: { originalName: string; format: string; hasExif: boolean }) {
  if (/screen[ _-]?shot|snimka[ _-]?zaslona|posnetek[ _-]?zaslona|zrzut[ _-]?ekranu/i.test(item.originalName)) {
    return true;
  }
  return item.format === "png" && !item.hasExif;
}

// Query words that mean "show me screenshots" in the languages the app ships.
const screenshotPhrases = [
  "screenshot",
  "screenshots",
  "screen shot",
  "snimka zaslona",
  "snimke zaslona",
  "snimka ekrana",
  "posnetek zaslona",
  "posnetki zaslona",
  "zaslonska slika",
];

export function isScreenshotQuery(query: string) {
  const normalized = query.trim().toLowerCase();
  return screenshotPhrases.includes(normalized);
}
