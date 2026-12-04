// Faces: find them, turn each one into a 128-d vector, and group the vectors
// into people.
//
// CLIP cannot do this — it knows "a person" but not *which* person — so faces
// get their own two models. Both are tiny next to CLIP (100 KB and 9 MB), and
// both are OpenCV's, which means the decoding below has a reference
// implementation to match rather than being reverse-engineered.
//
// Nobody is identified automatically. Clustering only says "these faces belong
// together"; a cluster stays anonymous until someone types a name for it.
//
// Database-free like ml.ts, so ml.check.ts can exercise the geometry and the
// clustering without opening SQLite.
import fs from "node:fs";
import path from "node:path";
import type * as ort from "onnxruntime-node";
import sharp, { type Sharp } from "sharp";
import { modelsRoot } from "./config.js";
import { dot, loadOnnx, normalize, sessionOptions } from "./ml.js";

export const FACE_DIMS = 128;

/**
 * Cosine similarity above which two faces are treated as the same person.
 *
 * OpenCV documents 0.363 as SFace's same-identity threshold. We run higher:
 * merging two people into one cluster is the mistake users notice and cannot
 * undo from the UI, whereas splitting one person into two just means being
 * asked their name twice.
 *
 * This is the knob to turn against a real library — it is a property of the
 * photos, not of the code.
 */
export const FACE_MATCH_THRESHOLD = 0.4;

// Square input for the detector. A multiple of 32 because the model predicts on
// stride-8/16/32 feature maps; 640 keeps faces in group photos big enough to
// survive the downscale.
const DETECT_SIZE = 640;
/**
 * OpenCV's own default is 0.9, but that assumes a full-resolution frame. We
 * letterbox into 640 px, which shrinks every face and drops its score with it:
 * measured over 25 real photos, 0.9 found 2 faces where 0.7 found 12. Below
 * about 0.5 the count climbs again on false positives that the size filter
 * then has to throw away.
 *
 * Another knob that belongs to the photos rather than the code — raise it if
 * strangers start appearing as people, lower it if faces are being missed.
 */
const DETECT_SCORE_THRESHOLD = 0.6;
const DETECT_NMS_THRESHOLD = 0.3;
const DETECT_STRIDES = [8, 16, 32];

const FACE_INPUT_SIZE = 112;
// Faces smaller than this in the original image carry too few pixels to embed
// reliably — usually a face in a crowd, which nobody is searching for by name.
const MIN_FACE_PIXELS = 40;

// The ArcFace 112x112 reference landmarks, in YuNet's output order:
// right eye, left eye, nose tip, right mouth corner, left mouth corner.
// ("right" is the subject's, so it sits on the left of the image.) Only the two
// eyes are used below, but the full template documents where the rest land.
const TEMPLATE_RIGHT_EYE = [38.2946, 51.6963];
const TEMPLATE_LEFT_EYE = [73.5318, 51.5014];

const modelFiles = {
  detector: path.join(modelsRoot, "faces", "detector.onnx"),
  embedder: path.join(modelsRoot, "faces", "embedder.onnx"),
};

export function faceModelsAvailable() {
  return Object.values(modelFiles).every((file) => fs.existsSync(file));
}

let detectorSession: Promise<ort.InferenceSession> | null = null;
let embedderSession: Promise<ort.InferenceSession> | null = null;

function detector() {
  detectorSession ||= loadOnnx().then(({ InferenceSession }) => InferenceSession.create(modelFiles.detector, sessionOptions));
  return detectorSession;
}

function embedder() {
  embedderSession ||= loadOnnx().then(({ InferenceSession }) => InferenceSession.create(modelFiles.embedder, sessionOptions));
  return embedderSession;
}

/* ---------- detection ---------- */

export type Detection = {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
  /** 5 (x, y) pairs, flattened, in detector-input pixels. */
  landmarks: number[];
};

/** The twelve tensors YuNet emits: one score, objectness, box and landmark head per stride. */
export type DetectorOutputs = Record<string, { data: Float32Array }>;

/**
 * Turns YuNet's twelve output tensors into boxes.
 *
 * The model emits, per stride, a classification score, an objectness score, a
 * box offset and five landmarks for every cell of the feature map. A cell at
 * (row, col) predicts a box centred at (col + dx) * stride, with size
 * exp(dw) * stride — offsets relative to the cell, not absolute pixels.
 *
 * This mirrors postProcess() in OpenCV's modules/objdetect/src/face_detect.cpp;
 * the score being the geometric mean of the two heads is theirs too.
 */
export function decodeDetections(outputs: DetectorOutputs, size: number, scoreThreshold: number): Detection[] {
  const detections: Detection[] = [];
  for (const stride of DETECT_STRIDES) {
    const cls = outputs[`cls_${stride}`].data;
    const obj = outputs[`obj_${stride}`].data;
    const bbox = outputs[`bbox_${stride}`].data;
    const kps = outputs[`kps_${stride}`].data;
    const cols = Math.floor(size / stride);
    const rows = Math.floor(size / stride);

    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const idx = r * cols + c;
        const clsScore = Math.min(Math.max(cls[idx], 0), 1);
        const objScore = Math.min(Math.max(obj[idx], 0), 1);
        const score = Math.sqrt(clsScore * objScore);
        if (score < scoreThreshold) continue;

        const cx = (c + bbox[idx * 4 + 0]) * stride;
        const cy = (r + bbox[idx * 4 + 1]) * stride;
        const width = Math.exp(bbox[idx * 4 + 2]) * stride;
        const height = Math.exp(bbox[idx * 4 + 3]) * stride;

        const landmarks: number[] = [];
        for (let n = 0; n < 5; n += 1) {
          landmarks.push((kps[idx * 10 + 2 * n] + c) * stride, (kps[idx * 10 + 2 * n + 1] + r) * stride);
        }
        detections.push({ x: cx - width / 2, y: cy - height / 2, width, height, score, landmarks });
      }
    }
  }
  return detections;
}

/**
 * Greedy non-maximum suppression. Neighbouring cells and different strides all
 * fire on the same face, so without this one person becomes a dozen detections
 * and, downstream, a dozen clusters.
 */
export function nonMaxSuppression(detections: Detection[], threshold: number) {
  const ordered = [...detections].sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const candidate of ordered) {
    if (kept.some((chosen) => intersectionOverUnion(candidate, chosen) > threshold)) continue;
    kept.push(candidate);
  }
  return kept;
}

function intersectionOverUnion(a: Detection, b: Detection) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const overlap = Math.max(0, right - left) * Math.max(0, bottom - top);
  const union = a.width * a.height + b.width * b.height - overlap;
  return union > 0 ? overlap / union : 0;
}

/**
 * Detects faces in `image`, returning boxes and landmarks in the pixels of the
 * image that was passed in — not of the stored original. The caller knows the
 * ratio between the two and does that last conversion.
 *
 * The image is letterboxed into a square rather than squashed: distorting the
 * aspect ratio costs real detections, and undoing a uniform scale afterwards is
 * one division.
 */
export async function detectFaces(image: Sharp, sourceWidth: number, sourceHeight: number) {
  const { data } = await image
    .resize(DETECT_SIZE, DETECT_SIZE, {
      fit: "contain",
      position: "left top",
      background: { r: 0, g: 0, b: 0 },
      kernel: "cubic",
    })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const session = await detector();
  const { Tensor } = await loadOnnx();
  const outputs = await session.run({
    input: new Tensor("float32", toBgrTensor(data, DETECT_SIZE * DETECT_SIZE), [1, 3, DETECT_SIZE, DETECT_SIZE]),
  });
  const decoded = decodeDetections(outputs as unknown as DetectorOutputs, DETECT_SIZE, DETECT_SCORE_THRESHOLD);
  const kept = nonMaxSuppression(decoded, DETECT_NMS_THRESHOLD);

  // `contain` scales by the longer side and pads the rest, so one factor maps
  // everything back — and because we pinned the image to the top left, there is
  // no pad offset to subtract.
  const scale = Math.min(DETECT_SIZE / sourceWidth, DETECT_SIZE / sourceHeight);
  return kept
    .map((detection) => ({
      ...detection,
      x: detection.x / scale,
      y: detection.y / scale,
      width: detection.width / scale,
      height: detection.height / scale,
      landmarks: detection.landmarks.map((value) => value / scale),
    }))
    .filter((detection) => detection.width >= MIN_FACE_PIXELS && detection.height >= MIN_FACE_PIXELS);
}

/** Interleaved RGB bytes to a planar BGR float tensor at 0..255, as OpenCV's blobFromImage produces. */
function toBgrTensor(rgb: Buffer | Uint8Array, pixels: number) {
  const tensor = new Float32Array(3 * pixels);
  for (let p = 0; p < pixels; p += 1) {
    tensor[p] = rgb[p * 3 + 2];
    tensor[pixels + p] = rgb[p * 3 + 1];
    tensor[2 * pixels + p] = rgb[p * 3 + 0];
  }
  return tensor;
}

/* ---------- alignment and embedding ---------- */

/**
 * Warps one face into the canonical 112x112 pose SFace was trained on, by
 * mapping the two detected eyes onto the template's eye positions.
 *
 * Cropping the box and resizing would be less code, but SFace's scores are only
 * meaningful on aligned crops — skip this and a tilted head stops matching the
 * same person photographed upright, which is exactly when clustering matters.
 *
 * The eyes alone fix rotation, scale and position, so this is a full similarity
 * transform. Sampling runs backwards from each output pixel (the only direction
 * that leaves no holes) with bilinear interpolation.
 *
 * ponytail: two-point fit rather than a least-squares fit over all five
 * landmarks — the extra three mostly correct for out-of-plane rotation, which a
 * 2-d warp cannot fix anyway.
 */
export function alignFace(
  rgb: Buffer | Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  landmarks: number[],
): Float32Array {
  const [rightEyeX, rightEyeY, leftEyeX, leftEyeY] = landmarks;
  const eyeDeltaX = leftEyeX - rightEyeX;
  const eyeDeltaY = leftEyeY - rightEyeY;
  const eyeDistance = Math.hypot(eyeDeltaX, eyeDeltaY) || 1;

  const templateDeltaX = TEMPLATE_LEFT_EYE[0] - TEMPLATE_RIGHT_EYE[0];
  const templateDeltaY = TEMPLATE_LEFT_EYE[1] - TEMPLATE_RIGHT_EYE[1];
  const templateDistance = Math.hypot(templateDeltaX, templateDeltaY);

  // Rotation and scale that carry the detected eye vector onto the template's.
  const angle = Math.atan2(eyeDeltaY, eyeDeltaX) - Math.atan2(templateDeltaY, templateDeltaX);
  const scale = eyeDistance / templateDistance;
  const cos = Math.cos(angle) * scale;
  const sin = Math.sin(angle) * scale;

  const sourceMidX = (rightEyeX + leftEyeX) / 2;
  const sourceMidY = (rightEyeY + leftEyeY) / 2;
  const templateMidX = (TEMPLATE_RIGHT_EYE[0] + TEMPLATE_LEFT_EYE[0]) / 2;
  const templateMidY = (TEMPLATE_RIGHT_EYE[1] + TEMPLATE_LEFT_EYE[1]) / 2;

  const pixels = FACE_INPUT_SIZE * FACE_INPUT_SIZE;
  const tensor = new Float32Array(3 * pixels);
  for (let outY = 0; outY < FACE_INPUT_SIZE; outY += 1) {
    for (let outX = 0; outX < FACE_INPUT_SIZE; outX += 1) {
      // Output -> source: rotate and scale about the template's eye midpoint,
      // then land on the detected midpoint.
      const dx = outX - templateMidX;
      const dy = outY - templateMidY;
      const sourceX = cos * dx - sin * dy + sourceMidX;
      const sourceY = sin * dx + cos * dy + sourceMidY;
      const out = outY * FACE_INPUT_SIZE + outX;
      // Planar BGR at 0..255, matching the detector's input convention.
      tensor[out] = sampleBilinear(rgb, sourceWidth, sourceHeight, sourceX, sourceY, 2);
      tensor[pixels + out] = sampleBilinear(rgb, sourceWidth, sourceHeight, sourceX, sourceY, 1);
      tensor[2 * pixels + out] = sampleBilinear(rgb, sourceWidth, sourceHeight, sourceX, sourceY, 0);
    }
  }
  return tensor;
}

/** Bilinear sample of one channel. Outside the image reads as black, matching a padded border. */
function sampleBilinear(
  rgb: Buffer | Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  channel: number,
) {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const at = (px: number, py: number) => rgb[(py * width + px) * 3 + channel];
  const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx;
  const bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
  return top * (1 - fy) + bottom * fy;
}

/** 128-d unit vector for one aligned face. */
export async function embedFace(aligned: Float32Array) {
  const session = await embedder();
  const { Tensor } = await loadOnnx();
  const output = await session.run({
    data: new Tensor("float32", aligned, [1, 3, FACE_INPUT_SIZE, FACE_INPUT_SIZE]),
  });
  return normalize(Float32Array.from(output.fc1.data as Float32Array));
}

/* ---------- clustering ---------- */

export type Cluster = { id: string; centroid: Float32Array; faceCount: number };

/**
 * The closest cluster this face belongs to, or null for a face that starts a
 * new one.
 *
 * Single pass, nearest centroid, no re-clustering: photos arrive over years, so
 * there is no batch to run k-means over, and re-partitioning a library would
 * silently rename people the user already named.
 *
 * ponytail: nearest-centroid, O(clusters) per face. A centroid drifts as a
 * cluster grows, so an early wrong merge is permanent — the upgrade path is
 * comparing against the k nearest member faces instead of the mean.
 */
export function nearestCluster(embedding: Float32Array, clusters: Cluster[], threshold = FACE_MATCH_THRESHOLD) {
  let best: Cluster | null = null;
  let bestScore = threshold;
  for (const cluster of clusters) {
    const score = dot(embedding, cluster.centroid);
    if (score >= bestScore) {
      best = cluster;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Folds a face into a cluster's mean and re-normalizes, so the centroid stays a
 * unit vector and dot products stay cosines. `faceCount` is the count BEFORE
 * this face.
 */
export function updateCentroid(centroid: Float32Array, faceCount: number, embedding: Float32Array) {
  const updated = new Float32Array(centroid.length);
  for (let i = 0; i < centroid.length; i += 1) {
    updated[i] = (centroid[i] * faceCount + embedding[i]) / (faceCount + 1);
  }
  return normalize(updated);
}
