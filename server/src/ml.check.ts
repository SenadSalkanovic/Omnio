// Self-check for content search: npm run check:ml
//
// Everything here runs on synthetic arrays and hand-built tensors, with no
// models loaded — `npm run check` must not need a 227 MB download to pass.
//
// The models themselves are not what breaks. What breaks is the glue around
// them: a mean pool that counts padding, a projection applied the wrong way
// round, a box decoded with the wrong stride, a centroid that stops being a
// unit vector. Each of those produces plausible-looking numbers and silently
// ruins every search result, so each one is pinned below.
import assert from "node:assert/strict";
import * as ort from "onnxruntime-node";
import {
  VectorSet,
  denseProject,
  dot,
  isScreenshot,
  isScreenshotQuery,
  meanPool,
  normalize,
  readSafetensor,
} from "./ml.js";
import {
  FACE_MATCH_THRESHOLD,
  alignFace,
  decodeDetections,
  nearestCluster,
  nonMaxSuppression,
  updateCentroid,
  type Detection,
  type DetectorOutputs,
} from "./mlFaces.js";

const close = (actual: number, expected: number, tolerance: number, message: string) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: got ${actual}, expected ~${expected}`);

// A one-float Identity graph verifies the native runtime without downloading models.
const identityModel = Buffer.from(
  "CAhCAhANOjsKEAoBeBIBeSIISWRlbnRpdHkSBXNtb2tlWg8KAXgSCgoICAESBAoCCAFiDwoBeRIKCggIARIECgIIAQ==",
  "base64",
);
const smokeSession = await ort.InferenceSession.create(identityModel, { executionProviders: ["cpu"] });
try {
  const output = await smokeSession.run({ x: new ort.Tensor("float32", Float32Array.of(42), [1]) });
  assert.deepEqual(output.y.data, Float32Array.of(42));
} finally {
  await smokeSession.release();
}

/* ---------- safetensors ---------- */
{
  const values = Float32Array.from([1, 2, 3, 4, 5, 6]);
  const header = Buffer.from(
    JSON.stringify({ "linear.weight": { dtype: "F32", shape: [2, 3], data_offsets: [0, 24] } }),
    "utf8",
  );
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(header.length));
  const file = Buffer.concat([length, header, Buffer.from(values.buffer)]);

  const tensor = readSafetensor(file, "linear.weight");
  assert.deepEqual(tensor.shape, [2, 3]);
  assert.deepEqual(Array.from(tensor.data), [1, 2, 3, 4, 5, 6]);
  assert.throws(() => readSafetensor(file, "nope"), /no tensor named/);

  // A shape that disagrees with the byte count means the file is truncated or
  // the wrong dtype was assumed. Reading it anyway yields garbage vectors that
  // still score, so this must throw rather than trust the header.
  const badHeader = Buffer.from(
    JSON.stringify({ "linear.weight": { dtype: "F32", shape: [2, 4], data_offsets: [0, 24] } }),
    "utf8",
  );
  const badLength = Buffer.alloc(8);
  badLength.writeBigUInt64LE(BigInt(badHeader.length));
  assert.throws(
    () => readSafetensor(Buffer.concat([badLength, badHeader, Buffer.from(values.buffer)]), "linear.weight"),
    /is 24 bytes, expected 32/,
  );
}

/* ---------- vector maths ---------- */
{
  const unit = normalize(Float32Array.from([3, 4]));
  close(Math.hypot(unit[0], unit[1]), 1, 1e-6, "normalize should produce a unit vector");
  close(unit[0], 0.6, 1e-6, "normalize should preserve direction");

  // Photos the indexer could not decode are stored as zero vectors. Dividing by
  // a zero length would make them NaN, and NaN comparisons would drop them into
  // arbitrary positions in the ranking instead of never matching.
  const zero = normalize(new Float32Array(4));
  assert.deepEqual(Array.from(zero), [0, 0, 0, 0], "a zero vector must survive normalize unchanged");

  close(dot(Float32Array.from([1, 2, 3]), Float32Array.from([4, 5, 6])), 32, 1e-6, "dot product");
}

/* ---------- mean pooling ---------- */
{
  // Three token slots, two real. The padding slot is deliberately extreme: if
  // it is averaged in, or if the divisor is the slot count instead of the token
  // count, the result moves and this fails.
  const width = 2;
  const hidden = Float32Array.from([2, 4, 4, 8, 1000, 1000]);
  const pooled = meanPool(hidden, [1, 1, 0], 3, width);
  assert.deepEqual(Array.from(pooled), [3, 6], "mean pool must ignore masked positions and divide by real tokens");

  const allMasked = meanPool(hidden, [0, 0, 0], 3, width);
  assert.deepEqual(Array.from(allMasked), [0, 0], "an empty query must not divide by zero");
}

/* ---------- dense projection ---------- */
{
  // Row-major [out, in]: 2 outputs from 3 inputs. Transposing the weight would
  // still produce numbers of a believable size, so the expected values here are
  // the guard against reading it the wrong way round.
  const weight = Float32Array.from([1, 0, 0, 0, 1, 1]);
  const projected = denseProject(Float32Array.from([5, 7, 11]), weight, 2);
  assert.deepEqual(Array.from(projected), [5, 18], "dense projection must read the weight as [out, in]");

  const unit = normalize(denseProject(Float32Array.from([5, 7, 11]), weight, 2));
  close(Math.hypot(unit[0], unit[1]), 1, 1e-6, "projected text vectors must be unit length to compare with images");
}

/* ---------- the searchable set ---------- */
{
  const set = new VectorSet();
  set.set("a", Float32Array.from([1, 0]));
  set.set("b", Float32Array.from([0.8, 0.6]));
  set.set("c", Float32Array.from([0, 1]));
  assert.equal(set.size, 3);

  // Under MIN_FOR_STANDOUT the deviation is meaningless, so only the floor and
  // the ranking apply.
  const hits = set.search(Float32Array.from([1, 0]), 10, 0.5, 2.5);
  assert.deepEqual(
    hits.map((hit) => hit.id),
    ["a", "b"],
    "a small set must fall back to the floor and plain ranking",
  );

  assert.equal(set.search(Float32Array.from([1, 0]), 1, 0.5, 2.5).length, 1, "limit must cap the result count");
  assert.deepEqual(new VectorSet().search(Float32Array.from([1, 0]), 10), [], "an unindexed user must not throw");

  // Re-indexing a photo must replace its vector, not add a second one — the
  // failure would be one photo appearing twice in every result.
  set.set("a", Float32Array.from([0, 1]));
  assert.equal(set.size, 3, "re-adding an id must overwrite in place");
  assert.deepEqual(
    set.search(Float32Array.from([0, 1]), 10, 0.9).map((hit) => hit.id),
    ["a", "c"],
  );

  // Deletion swaps in the last element; getting that wrong loses or duplicates
  // an unrelated photo rather than the deleted one.
  set.delete("a");
  assert.equal(set.size, 2);
  const remaining = set.search(Float32Array.from([1, 1]), 10, -1).map((hit) => hit.id);
  assert.deepEqual([...remaining].sort(), ["b", "c"], "deleting must remove only the named id");
  set.delete("missing");
  assert.equal(set.size, 2, "deleting an unknown id must be a no-op");
}

/* ---------- standing out from the library ---------- */
{
  // 60 photos that all score alike, plus three that genuinely match. The point
  // of the cut is that "matching" is measured against the crowd, not against a
  // fixed number — CLIP's cosines sit in too narrow a band for a fixed one.
  const query = Float32Array.from([1, 0]);
  const set = new VectorSet();
  const noise = Float32Array.from([0.6, 0.8]);
  for (let i = 0; i < 60; i += 1) set.set(`noise${i}`, noise);
  // A middle tier — photos that are somewhat related, the way a query for
  // "beach" half-matches every other outdoor photo.
  for (let i = 0; i < 5; i += 1) set.set(`mid${i}`, Float32Array.from([0.85, 0.5268]));
  set.set("hit1", query);
  set.set("hit2", Float32Array.from([0.999, 0.045]));
  set.set("hit3", Float32Array.from([0.995, 0.1]));

  const found = set.search(query, 100, 0, 2.5).map((hit) => hit.id);
  assert.deepEqual(found, ["hit1", "hit2", "hit3"], "only the photos standing clear of the crowd come back");

  // The bar has to actually move the cut. If it were an absolute threshold
  // instead of a distribution-relative one, neither of these would change.
  assert.ok(set.search(query, 100, 0, 6).length < found.length, "a higher bar must return fewer photos");
  assert.equal(set.search(query, 100, 0, 1.5).length, 8, "a lower bar must admit the middle tier");

  // The same shape at ten times the size must not return ten times as many —
  // that is the whole reason this is not a fraction of the top score.
  const bigger = new VectorSet();
  for (let i = 0; i < 600; i += 1) bigger.set(`noise${i}`, noise);
  bigger.set("hit1", Float32Array.from([1, 0]));
  bigger.set("hit2", Float32Array.from([0.999, 0.045]));
  bigger.set("hit3", Float32Array.from([0.995, 0.1]));
  assert.deepEqual(
    bigger.search(Float32Array.from([1, 0]), 100, 0, 2.5).map((hit) => hit.id),
    ["hit1", "hit2", "hit3"],
    "result size must track the photos that stand out, not the library size",
  );

  // Tombstones for undecodable files must not reach the set. They match
  // nothing, but they widen the deviation the cut is measured against — a
  // handful among a thousand real photos was enough to push the cut above the
  // best genuine match and return nothing for every query.
  const withTombstones = new VectorSet();
  for (let i = 0; i < 60; i += 1) withTombstones.set(`noise${i}`, noise);
  withTombstones.set("hit1", query);
  withTombstones.set("hit2", Float32Array.from([0.999, 0.045]));
  withTombstones.set("hit3", Float32Array.from([0.995, 0.1]));
  for (let i = 0; i < 15; i += 1) withTombstones.set(`unreadable${i}`, new Float32Array(2));
  assert.equal(withTombstones.size, 63, "an all-zero vector must never be stored");
  assert.deepEqual(
    withTombstones.search(query, 100, 0, 2.5).map((hit) => hit.id),
    ["hit1", "hit2", "hit3"],
    "unreadable files must not skew the distribution the cut is measured against",
  );

  // Overwriting a real vector with a tombstone (a re-index that failed) must
  // remove it rather than leave the stale one searchable.
  withTombstones.set("hit2", new Float32Array(2));
  assert.equal(withTombstones.size, 62, "a tombstone over an existing id must remove it");

  // Every vector identical: no spread to measure, and nothing may divide by it.
  const flat = new VectorSet();
  for (let i = 0; i < 40; i += 1) flat.set(`same${i}`, Float32Array.from([1, 0]));
  const flatHits = flat.search(Float32Array.from([1, 0]), 100, 0, 2.5);
  assert.equal(flatHits.length, 40, "a library with no spread must fall back to ranking, not return nothing");
  assert.ok(
    flatHits.every((hit) => Number.isFinite(hit.score)),
    "a zero deviation must not produce NaN scores",
  );
}

/* ---------- face detection decode ---------- */
{
  // One 64x64 input, so the stride-8 head is an 8x8 grid. Only cell (row 1,
  // col 2) fires; everything else stays below threshold.
  const size = 64;
  const outputs: DetectorOutputs = {};
  for (const stride of [8, 16, 32]) {
    const cells = (size / stride) ** 2;
    outputs[`cls_${stride}`] = { data: new Float32Array(cells) };
    outputs[`obj_${stride}`] = { data: new Float32Array(cells) };
    outputs[`bbox_${stride}`] = { data: new Float32Array(cells * 4) };
    outputs[`kps_${stride}`] = { data: new Float32Array(cells * 10) };
  }
  const idx = 1 * 8 + 2;
  outputs.cls_8.data[idx] = 1;
  outputs.obj_8.data[idx] = 1;
  // Offsets are relative to the cell, and the size is logarithmic: exp(ln 4) * 8
  // gives a 32 px box. A decode that forgets the exp, or multiplies by the
  // wrong stride, lands somewhere plausible but wrong.
  outputs.bbox_8.data.set([0.5, 0.5, Math.log(4), Math.log(4)], idx * 4);

  const decoded = decodeDetections(outputs, size, 0.5);
  assert.equal(decoded.length, 1, "exactly one cell was above threshold");
  const [face] = decoded;
  close(face.score, 1, 1e-6, "score is the geometric mean of the two heads");
  close(face.width, 32, 1e-4, "box width");
  close(face.height, 32, 1e-4, "box height");
  close(face.x, 4, 1e-4, "box left edge: centre (20) minus half the width");
  close(face.y, -4, 1e-4, "box top edge may fall outside the image");
  close(face.landmarks[0], 16, 1e-4, "landmarks are cell-relative too");
  close(face.landmarks[1], 8, 1e-4, "landmarks are cell-relative too");

  // The geometric mean means either head alone is not enough to pass.
  outputs.obj_8.data[idx] = 0;
  assert.equal(decodeDetections(outputs, size, 0.5).length, 0, "objectness must gate the score");
}

/* ---------- non-maximum suppression ---------- */
{
  const at = (x: number, y: number, score: number): Detection => ({
    x,
    y,
    width: 10,
    height: 10,
    score,
    landmarks: new Array(10).fill(0),
  });

  // Neighbouring cells and separate strides all fire on one face. Without
  // suppression that face becomes several detections and then several people.
  const merged = nonMaxSuppression([at(0, 0, 0.8), at(1, 1, 0.95), at(2, 0, 0.7)], 0.3);
  assert.equal(merged.length, 1, "overlapping boxes collapse to one");
  close(merged[0].score, 0.95, 1e-6, "the strongest box wins, not the first");

  const separate = nonMaxSuppression([at(0, 0, 0.9), at(100, 100, 0.8)], 0.3);
  assert.equal(separate.length, 2, "two genuinely different faces must both survive");
}

/* ---------- face alignment ---------- */
{
  // A 200x200 image whose red channel encodes x and green channel encodes y, so
  // reading a pixel out of the aligned crop tells us exactly which source pixel
  // the warp sampled.
  const width = 200;
  const height = 200;
  const image = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3;
      image[at] = x;
      image[at + 1] = y;
    }
  }

  // Eyes level and 80 px apart, centred at (100, 80).
  const landmarks = [60, 80, 140, 80, 100, 110, 70, 140, 130, 140];
  const aligned = alignFace(image, width, height, landmarks);

  const pixels = 112 * 112;
  // Reads which source pixel the warp pulled into an output slot. Planar BGR,
  // so red (source x) is the last plane and green (source y) the middle one.
  const sampledAt = (crop: Float32Array, x: number, y: number) => {
    const at = Math.round(y) * 112 + Math.round(x);
    return { x: crop[2 * pixels + at], y: crop[pixels + at] };
  };

  // The property that matters: the template's eye slots must pull from the
  // pixels the detector called eyes. Sampling on the nearest whole pixel costs
  // up to one output pixel of error, magnified by the 80/35.2 scale — hence a
  // tolerance of ~2.5 source pixels rather than an exact figure. Re-deriving
  // the transform here to predict an exact value would only test the test.
  const eyeTolerance = 2.5;
  const rightEye = sampledAt(aligned, 38.2946, 51.6963);
  close(rightEye.x, 60, eyeTolerance, "template right-eye slot must sample the detected right eye");
  close(rightEye.y, 80, eyeTolerance, "template right-eye slot must sample the detected right eye");

  const leftEye = sampledAt(aligned, 73.5318, 51.5014);
  close(leftEye.x, 140, eyeTolerance, "template left-eye slot must sample the detected left eye");
  close(leftEye.y, 80, eyeTolerance, "template left-eye slot must sample the detected left eye");

  // A tilted face must come out upright, or SFace scores the same person as a
  // stranger. Eyes rotated a quarter turn: right eye above left eye, same
  // midpoint. A flipped rotation sign sends this to the left eye at y=120.
  const tilted = alignFace(image, width, height, [100, 40, 100, 120, 130, 80, 100, 110, 100, 150]);
  const tiltedRightEye = sampledAt(tilted, 38.2946, 51.6963);
  close(tiltedRightEye.x, 100, eyeTolerance, "a quarter-turn tilt must be rotated back");
  close(tiltedRightEye.y, 40, eyeTolerance, "a quarter-turn tilt must be rotated back");

  // Sampling outside the image must read as black rather than wrapping around
  // to the opposite edge, which would paste a stripe of unrelated pixels into
  // the crop.
  const edge = alignFace(image, width, height, [-500, -500, -420, -500, -460, -470, -490, -440, -430, -440]);
  assert.ok(
    edge.every((value) => value === 0),
    "a face entirely outside the frame must sample as black",
  );
}

/* ---------- clustering ---------- */
{
  const person = normalize(Float32Array.from([1, 0.1, 0]));
  const samePerson = normalize(Float32Array.from([0.96, 0.2, 0.05]));
  const otherPerson = normalize(Float32Array.from([0, 0.2, 1]));

  const clusters = [{ id: "p1", centroid: person, faceCount: 1 }];
  assert.equal(nearestCluster(samePerson, clusters)?.id, "p1", "two views of one face must land in the same cluster");
  assert.equal(nearestCluster(otherPerson, clusters), null, "a different face must start its own cluster");
  assert.equal(nearestCluster(samePerson, []), null, "the first face of all has nothing to join");

  // With several candidates the nearest must win, not the first one over the line.
  const many = [
    { id: "far", centroid: normalize(Float32Array.from([0.6, 0.8, 0])), faceCount: 1 },
    { id: "near", centroid: person, faceCount: 1 },
  ];
  assert.equal(nearestCluster(samePerson, many)?.id, "near", "the closest cluster wins, not the first match");

  // The centroid has to stay a unit vector or the threshold quietly drifts as
  // clusters grow, and comparisons stop being cosines.
  const updated = updateCentroid(person, 1, samePerson);
  close(Math.hypot(...Array.from(updated)), 1, 1e-6, "an updated centroid must stay unit length");
  assert.ok(dot(updated, person) > 0.9 && dot(updated, samePerson) > 0.9, "the centroid must sit between its members");

  // A big cluster must barely move for one new face; a small one moves a lot.
  const heavy = updateCentroid(person, 500, otherPerson);
  assert.ok(dot(heavy, person) > 0.999, "one face must not drag a large cluster off its centre");

  assert.ok(FACE_MATCH_THRESHOLD > 0.363, "threshold must stay above OpenCV's, biasing toward splitting people");
}

/* ---------- screenshots ---------- */
{
  assert.equal(
    isScreenshot({ originalName: "Screenshot_20240712-181233.png", format: "png", hasExif: false }),
    true,
    "the filename every phone uses",
  );
  assert.equal(
    isScreenshot({ originalName: "snimka zaslona 2024.jpg", format: "jpeg", hasExif: true }),
    true,
    "the filename wins even when the file was re-encoded with EXIF",
  );
  assert.equal(
    isScreenshot({ originalName: "img_1234.png", format: "png", hasExif: false }),
    true,
    "a PNG with no camera metadata is a screen capture",
  );
  assert.equal(
    isScreenshot({ originalName: "IMG_1234.JPG", format: "jpeg", hasExif: true }),
    false,
    "a camera photo must never be filed as a screenshot",
  );
  assert.equal(
    isScreenshot({ originalName: "scan.png", format: "png", hasExif: true }),
    false,
    "PNG alone is not enough — EXIF means something produced it as an image",
  );

  assert.equal(isScreenshotQuery(" Screenshots "), true, "queries are trimmed and case-folded");
  assert.equal(isScreenshotQuery("posnetek zaslona"), true, "Slovenian");
  assert.equal(isScreenshotQuery("snimka zaslona"), true, "Croatian");
  assert.equal(isScreenshotQuery("screenshot of my cat"), false, "a longer phrase is a normal semantic query");
}

console.log("content search check passed");
