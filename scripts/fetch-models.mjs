// Downloads the ONNX models that power content search into data/models/.
// Run once per install: npm run models:fetch
//
// Nothing else in the app downloads anything at runtime — the server only ever
// reads this directory, and if it is missing search silently falls back to
// matching filenames. That keeps the installers small and the server offline.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { repoRoot } from "./branding.mjs";

const root = repoRoot;
const dataRoot = process.env.DATA_ROOT ? path.resolve(process.env.DATA_ROOT) : path.join(root, "data");
const modelsRoot = path.join(dataRoot, "models");
const revisions = {
  "Xenova/clip-vit-base-patch32": "d15189d7028b43f1d3e65039190477f6af591c2a",
  "sentence-transformers/clip-ViT-B-32-multilingual-v1": "58edf8cada9e398793dca955574a48cbb7f18be2",
  "opencv/face_detection_yunet": "3cc26e7f1014a5ee5d74a42acee58bafc9d0a310",
  "opencv/face_recognition_sface": "3d7082438a6e4551e840c9b2bb60b71e8da4b524",
};

// `to` is the path under data/models/; `from` is repo + file on the Hub.
// The quantized variants are the point: 236 MB total instead of 1.5 GB, for a
// ranking difference nobody can see in a photo gallery.
const files = [
  // CLIP ViT-B/32 image tower. Produces the 512-d vector stored per photo.
  ["clip-vision/model.onnx", "Xenova/clip-vit-base-patch32", "onnx/vision_model_quantized.onnx"],
  ["clip-vision/preprocessor_config.json", "Xenova/clip-vit-base-patch32", "preprocessor_config.json"],

  // Multilingual text tower, distilled to share the image tower's 512-d space.
  // Covers 50+ languages including hr and sl — the app's two non-English
  // locales — so "mačka" and "cat" land in the same place.
  ["clip-text/model.onnx", "sentence-transformers/clip-ViT-B-32-multilingual-v1", "onnx/model_quint8_avx2.onnx"],
  ["clip-text/tokenizer.json", "sentence-transformers/clip-ViT-B-32-multilingual-v1", "tokenizer.json"],
  ["clip-text/tokenizer_config.json", "sentence-transformers/clip-ViT-B-32-multilingual-v1", "tokenizer_config.json"],
  // The ONNX export above is the DistilBERT backbone only — it stops at 768-d
  // token states. This is the 512x768 projection that finishes the job; the
  // server applies it after mean pooling. See denseProjection in ml.ts.
  ["clip-text/dense.safetensors", "sentence-transformers/clip-ViT-B-32-multilingual-v1", "2_Dense/model.safetensors"],

  // Faces: detection is ~100 KB and runs in milliseconds, embedding is 128-d.
  ["faces/detector.onnx", "opencv/face_detection_yunet", "face_detection_yunet_2023mar_int8.onnx"],
  ["faces/embedder.onnx", "opencv/face_recognition_sface", "face_recognition_sface_2021dec_int8.onnx"],
];

function megabytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Downloads to a temp file and renames, so an interrupted run never leaves a
// truncated model behind for the server to load and fail on cryptically.
async function download(repo, file, target) {
  const url = `https://huggingface.co/${repo}/resolve/${revisions[repo]}/${file}`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`${url} -> HTTP ${response.status}`);
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.part`;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
  await fsp.rename(temp, target);
  return (await fsp.stat(target)).size;
}

let total = 0;
for (const [to, repo, from] of files) {
  const target = path.join(modelsRoot, to);
  const existing = await fsp.stat(target).catch(() => null);
  if (existing) {
    console.log(`have  ${to} (${megabytes(existing.size)})`);
    total += existing.size;
    continue;
  }
  process.stdout.write(`get   ${to} ... `);
  const size = await download(repo, from, target);
  total += size;
  console.log(megabytes(size));
}

await fsp.cp(path.join(root, "licenses", "models"), path.join(modelsRoot, "licenses"), { recursive: true });
await fsp.copyFile(path.join(root, "licenses", "README.md"), path.join(modelsRoot, "MODEL_NOTICES.md"));
console.log(`\nModels ready in ${modelsRoot} (${megabytes(total)}). Restart the server to start indexing.`);
