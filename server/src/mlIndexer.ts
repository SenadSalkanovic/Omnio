import { waitForStorageWrite } from "./storageWrites.js";
import { keyFingerprint, LibraryLockedError, libraryKey, readRecoveryKey } from "./libraryKeys.js";
import { mediaImage } from "./mediaInput.js";
// The background job that makes photos searchable.
//
// It claims work by absence: anything in media_items without a row in
// media_embeddings still needs indexing. That one query covers both jobs — the
// backfill of a library uploaded before this feature existed, and every new
// upload afterwards — which is why nothing in the upload path had to change,
// and why a restart mid-run simply picks up where it stopped.
//
// It is also the only writer of vectors, so it owns the in-memory copy the
// search endpoint reads.
import { randomUUID as uuid } from "node:crypto";
import path from "node:path";
import { all, one, run } from "./db.js";
import {
  VectorSet,
  embedImage,
  fromRawPixels,
  isScreenshot,
  modelsAvailable,
  workingImage,
  EMBEDDING_DIMS,
} from "./ml.js";
import {
  alignFace,
  detectFaces,
  embedFace,
  faceModelsAvailable,
  nearestCluster,
  updateCentroid,
  type Cluster,
} from "./mlFaces.js";
import { getUserById } from "./repositories.js";
import { storageRootsForUser } from "./storage.js";
import type { MediaRow } from "./types.js";
import sharp from "sharp";

// Small enough that a shutdown loses almost nothing, large enough that the
// query overhead disappears against the inference cost.
const BATCH_SIZE = 16;
// Nothing to do: wait before asking again. New uploads wait at most this long.
const IDLE_MS = 30_000;
// A first pass takes hours, so it reports where it is at this interval.
const PROGRESS_EVERY_MS = 60_000;
// A photo takes a second or so; this keeps the loop from monopolising a core
// on a machine that is also serving requests and transcoding video.
const BREATHE_MS = 50;

/* ---------- blobs ---------- */

function toBlob(vector: Float32Array) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** Copies out of the SQLite buffer — the view must not alias memory better-sqlite3 reuses. */
export function fromBlob(blob: Buffer) {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

/* ---------- the in-memory index ---------- */

const vectorSets = new Map<string, VectorSet>();

/**
 * Every indexed vector for one user, loaded from the database on first use.
 *
 * Deleted photos are NOT evicted here. The search route resolves ids against
 * media_items and drops whatever no longer exists, which it has to do for
 * authorization anyway — so a stale vector costs one wasted dot product until
 * the next restart, and needs no invalidation hook on the delete path.
 */
export function vectorsForUser(userId: string) {
  const cached = vectorSets.get(userId);
  if (cached) return cached;

  const set = new VectorSet();
  for (const row of all<{ mediaId: string; embedding: Buffer }>(
    "SELECT mediaId, embedding FROM media_embeddings WHERE userId = ?",
    [userId],
  )) {
    set.set(row.mediaId, fromBlob(row.embedding));
  }
  vectorSets.set(userId, set);
  return set;
}

/* ---------- face clusters ---------- */

const clusterCache = new Map<string, Cluster[]>();

function clustersForUser(userId: string) {
  const cached = clusterCache.get(userId);
  if (cached) return cached;
  const clusters = all<{ id: string; centroid: Buffer; faceCount: number }>(
    "SELECT id, centroid, faceCount FROM people WHERE userId = ?",
    [userId],
  ).map((row) => ({ id: row.id, centroid: fromBlob(row.centroid), faceCount: row.faceCount }));
  clusterCache.set(userId, clusters);
  return clusters;
}

/**
 * Files one face: into the nearest existing person, or into a new one.
 *
 * Nothing here decides *who* someone is — only that two faces are the same
 * person. The cluster stays nameless until a human answers the question.
 */
function assignFace(userId: string, mediaId: string, box: string, score: number, embedding: Float32Array) {
  const clusters = clustersForUser(userId);
  const match = nearestCluster(embedding, clusters);
  let personId: string;

  if (match) {
    personId = match.id;
    // The centroid is kept in step in memory and in the database together, or
    // the next restart would cluster against a different centre than this run.
    match.centroid = updateCentroid(match.centroid, match.faceCount, embedding);
    match.faceCount += 1;
    run("UPDATE people SET centroid = ?, faceCount = ? WHERE id = ?", [
      toBlob(match.centroid),
      match.faceCount,
      match.id,
    ]);
  } else {
    personId = uuid();
    clusters.push({ id: personId, centroid: embedding, faceCount: 1 });
    run(
      "INSERT INTO people (id, userId, name, centroid, faceCount, dismissed, createdAt) VALUES (?, ?, '', ?, 1, 0, ?)",
      [personId, userId, toBlob(embedding), new Date().toISOString()],
    );
  }

  run("INSERT INTO faces (id, mediaId, userId, personId, box, score, embedding) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    uuid(),
    mediaId,
    userId,
    personId,
    box,
    score,
    toBlob(embedding),
  ]);
}

/* ---------- indexing one item ---------- */

type Pending = Pick<MediaRow, "id" | "userId" | "mediaType" | "originalName" | "storagePath" | "thumbnailPath">;

async function indexItem(item: Pending) {
  const user = getUserById(item.userId);
  if (!user) return;
  const roots = storageRootsForUser(user);
  // Videos are indexed through their poster frame — one decode, and it makes
  // the whole library searchable rather than just the photos.
  const source =
    item.mediaType === "video"
      ? path.join(roots.thumbs, item.thumbnailPath)
      : path.join(roots.originals, item.storagePath);

  const input = await mediaImage({ file: source, key: libraryKey(user) });
  const decoded = await workingImage(input).catch(() => null);
  if (!decoded) {
    // Most camera RAW, and anything truncated past saving. A zero vector never
    // matches anything and marks the item done, so the loop does not come back
    // to it forever. Deleting the row is how you ask for another attempt.
    storeEmbedding(item, new Float32Array(EMBEDDING_DIMS), false);
    return;
  }

  const { data, info } = decoded;
  const embedding = await embedImage(fromRawPixels(data, info.width, info.height));

  // The screenshot test needs the container format and whether a camera left
  // an EXIF block behind, which only the original carries — a video poster is
  // always a WebP we generated, so it is never a screenshot.
  let screenshot = false;
  if (item.mediaType === "photo") {
    const metadata = await sharp(input, { failOn: "none" })
      .metadata()
      .catch(() => null);
    screenshot = isScreenshot({
      originalName: item.originalName,
      format: metadata?.format || "",
      hasExif: Boolean(metadata?.exif),
    });
  }

  storeEmbedding(item, embedding, screenshot);
  // Screenshots are full of faces that are not people in anyone's life: memes,
  // avatars, cartoon characters, a news anchor. They cluster like anybody else
  // and would have the naming card asking who a cartoon is, so the face pass
  // skips them. They stay searchable by content either way.
  if (!screenshot) await indexFaces(item, data, info.width, info.height);
}

function storeEmbedding(item: Pending, embedding: Float32Array, screenshot: boolean) {
  run(
    `INSERT INTO media_embeddings (mediaId, userId, embedding, isScreenshot, indexedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(mediaId) DO UPDATE SET embedding = excluded.embedding, isScreenshot = excluded.isScreenshot`,
    [item.id, item.userId, toBlob(embedding), screenshot ? 1 : 0, new Date().toISOString()],
  );
  vectorsForUser(item.userId).set(item.id, embedding);
}

async function indexFaces(item: Pending, data: Buffer, width: number, height: number) {
  if (!faceModelsAvailable()) return;
  const detections = await detectFaces(fromRawPixels(data, width, height), width, height).catch(() => []);
  for (const detection of detections) {
    // Alignment reads the same decoded pixels the detector ran on, so the
    // landmark coordinates need no conversion.
    const aligned = alignFace(data, width, height, detection.landmarks);
    const embedding = await embedFace(aligned).catch(() => null);
    if (!embedding) continue;
    const box = [detection.x, detection.y, detection.width, detection.height].map(Math.round).join(",");
    assignFace(item.userId, item.id, box, detection.score, embedding);
  }
}

/* ---------- the loop ---------- */

function nextBatch() {
  // A video whose poster has not been produced yet is skipped rather than
  // marked done — without that condition it would come straight back on the
  // next query and spin the loop.
  let fingerprint: string | null = null;
  try {
    fingerprint = keyFingerprint(readRecoveryKey());
  } catch (error) {
    if (!(error instanceof LibraryLockedError)) throw error;
  }
  return all<Pending>(
    `SELECT m.id, m.userId, m.mediaType, m.originalName, m.storagePath, m.thumbnailPath
       FROM media_items m JOIN users u ON u.id = m.userId
      WHERE (u.fileEncryption != 'secure' OR u.fileKeyInput = ?)
        AND NOT EXISTS (SELECT 1 FROM media_embeddings e WHERE e.mediaId = m.id)
        AND (m.mediaType = 'photo' OR m.thumbnailPath != '')
      LIMIT ?`,
    [fingerprint, BATCH_SIZE],
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Indexes one batch and reports how many items it got through. Zero means the
 * library is fully indexed.
 */
export async function indexOnce() {
  const batch = nextBatch();
  let indexed = 0;
  for (const item of batch) {
    // One bad file must never stop the loop — the whole library behind it would
    // stay unsearchable.
    const release = await waitForStorageWrite();
    try {
      await indexItem(item);
    } catch (error) {
      if (error instanceof LibraryLockedError) continue;
      console.error(`Content search: could not index ${item.id}:`, error instanceof Error ? error.message : error);
      storeEmbedding(item, new Float32Array(EMBEDDING_DIMS), false);
    } finally {
      release();
    }
    indexed++;
    await sleep(BREATHE_MS);
  }
  return indexed;
}

/** How many media items are still waiting to be indexed. */
export function pendingCount() {
  return (
    one<{ count: number }>(
      `SELECT COUNT(*) AS count FROM media_items m
        WHERE NOT EXISTS (SELECT 1 FROM media_embeddings e WHERE e.mediaId = m.id)`,
    )?.count ?? 0
  );
}

/** "3h 45m" / "12m" / "40s" — a rough figure a person can act on, not a precise one. */
function humanDuration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Runs until the process exits. Started after the video-derivative sweep so the
 * two never fight over the CPU on a cold boot.
 *
 * A first pass over a real library is hours of work, and a search run during it
 * quietly returns less than it should. So it says where it is roughly once a
 * minute: without that the only honest reading of the log is "it started", and
 * incomplete results look like a broken feature rather than an unfinished job.
 *
 * ponytail: progress goes to the log, not to a table or an endpoint. A person
 * setting this up is watching the server output; if the apps ever need to show
 * it, pendingCount() above is what they would ask.
 */
export async function runIndexer() {
  if (!modelsAvailable()) {
    console.log("Content search is off: no models in data/models. Run `npm run models:fetch` to enable it.");
    return;
  }

  const total = pendingCount();
  if (total) {
    console.log(`Content search: ${total} item(s) to index. Search works meanwhile, on whatever is done so far.`);
  }

  let done = 0;
  let startedAt = Date.now();
  let lastReport = Date.now();

  for (;;) {
    const indexed = await indexOnce();
    if (indexed) {
      done += indexed;
      if (Date.now() - lastReport >= PROGRESS_EVERY_MS) {
        lastReport = Date.now();
        const each = (Date.now() - startedAt) / done;
        const left = Math.max(total - done, 0);
        // The remaining count comes from the total measured at boot, so uploads
        // arriving mid-run make it an under-estimate rather than a wrong one.
        const eta = left ? `, about ${humanDuration(left * each)} left` : "";
        const percent = total ? ` (${Math.floor((done / total) * 100)}%)` : "";
        console.log(
          `Content search: ${done}/${total || done} indexed${percent}, ${(each / 1000).toFixed(1)}s each${eta}.`,
        );
      }
      continue;
    }

    if (done) {
      console.log(`Content search: ${done} item(s) indexed in ${humanDuration(Date.now() - startedAt)}. Up to date.`);
      done = 0;
    }
    await sleep(IDLE_MS);
    // The next burst is new uploads, not the backfill — time it from here so
    // its rate is not averaged with the hours that came before.
    startedAt = Date.now();
    lastReport = Date.now();
  }
}
