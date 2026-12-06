import { libraryKey } from "../libraryKeys.js";
import { mediaImage } from "../mediaInput.js";
// Searching by what a photo contains, and naming the people in it.
//
// One endpoint answers every kind of query the search box accepts, because the
// user does not know or care which kind they are typing. "IMG_2231", "mačka",
// "screenshot" and a person's nickname all go to the same place and come back
// as one ranked list of media items, in the shape every client already renders.
//
// Filename matching runs whether or not the models are installed, so this
// endpoint is always a superset of the search the app had before.
import path from "node:path";
import { Router } from "express";
import { all, one, run } from "../db.js";
import { withDerivativeSlot } from "../mediaIngest.js";
import { embedText, fromRawPixels, isScreenshotQuery, modelsAvailable, workingImage } from "../ml.js";
import { vectorsForUser } from "../mlIndexer.js";
import { getMediaForUser, mediaResponse } from "../repositories.js";
import { setImmutableCache, storageRootsForUser } from "../storage.js";
import type { MediaRow } from "../types.js";

// Scores above anything the semantic scan can produce (which tops out around
// 0.35), so a literal match always outranks a resemblance. Someone typing a
// person's name wants that person, not photos that look similar.
const EXACT_MATCH_SCORE = 2;
const FILENAME_MATCH_SCORE = 1;

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;

// How many faces a cluster needs before we interrupt someone to ask who it is.
// Below this it is usually a passer-by in the background of one photo.
const MIN_FACES_TO_ASK = 3;

// Rendered at roughly 96 CSS pixels and cropped to a circle; this survives a
// high-density screen without storing anything.
const FACE_CROP_SIZE = 192;
// Detectors box the face tightly. A portrait wants some hair and chin around it.
const FACE_CROP_PADDING = 0.45;

/** `%` and `_` are wildcards in LIKE, so a filename search for "50%" must not match everything. */
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export function createSearchRouter() {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const query = String(req.query.q || "").trim();
      const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT);
      const userId = req.auth!.id;
      if (!query) return res.json({ items: [] });

      // Best score wins per item: a photo can match the query several ways and
      // should be ranked by its strongest reason, not the last one checked.
      const scores = new Map<string, number>();
      const bump = (id: string, score: number) => scores.set(id, Math.max(scores.get(id) ?? 0, score));

      // 1. Filename. The search this app has always had, and the one that keeps
      //    working with no models installed.
      for (const row of all<{ id: string }>(
        `SELECT id FROM media_items WHERE userId = ? AND originalName LIKE ? ESCAPE '\\' LIMIT ?`,
        [userId, `%${escapeLike(query)}%`, limit],
      )) {
        bump(row.id, FILENAME_MATCH_SCORE);
      }

      if (modelsAvailable()) {
        // 2. "screenshot", in any of the languages the app ships.
        if (isScreenshotQuery(query)) {
          for (const row of all<{ mediaId: string }>(
            "SELECT mediaId FROM media_embeddings WHERE userId = ? AND isScreenshot = 1 LIMIT ?",
            [userId, limit],
          )) {
            bump(row.mediaId, EXACT_MATCH_SCORE);
          }
        }

        // 3. A name someone gave a face. Substring, so a first name finds a
        //    person saved as "Ana Marija".
        for (const row of all<{ mediaId: string }>(
          `SELECT DISTINCT f.mediaId FROM faces f
             JOIN people p ON p.id = f.personId
            WHERE p.userId = ? AND p.name != '' AND p.name LIKE ? ESCAPE '\\' LIMIT ?`,
          [userId, `%${escapeLike(query)}%`, limit],
        )) {
          bump(row.mediaId, EXACT_MATCH_SCORE);
        }

        // 4. What the photo actually shows. The vector set decides which hits
        //    stand out far enough from this library to be worth returning.
        const vector = await embedText(query);
        for (const hit of vectorsForUser(userId).search(vector, limit)) {
          bump(hit.id, hit.score);
        }
      }

      if (!scores.size) return res.json({ items: [] });

      // Resolving through media_items is what enforces ownership and quietly
      // drops anything deleted since it was indexed — the in-memory vectors are
      // never pruned, and this is why they do not need to be.
      const ids = [...scores.keys()];
      const rows = all<MediaRow>(
        `SELECT * FROM media_items WHERE userId = ? AND id IN (${ids.map(() => "?").join(",")})`,
        [userId, ...ids],
      );
      rows.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
      return res.json({ items: rows.slice(0, limit).map(mediaResponse) });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

export function createPeopleRouter() {
  const router = Router();

  // Everyone named, plus a face to show for each.
  router.get("/", (req, res) => {
    const people = all<{ id: string; name: string; faceCount: number; coverFaceId: string | null }>(
      `SELECT p.id, p.name, p.faceCount,
              (SELECT f.id FROM faces f WHERE f.personId = p.id ORDER BY f.score DESC LIMIT 1) AS coverFaceId
         FROM people p
        WHERE p.userId = ? AND p.name != ''
        ORDER BY p.faceCount DESC`,
      [req.auth!.id],
    );
    return res.json({ people: people.map((person) => ({ ...person, cropUrl: cropUrl(person.coverFaceId) })) });
  });

  /**
   * The next face worth asking about, or null.
   *
   * One at a time on purpose: the question is "who is this?" with a single
   * photo, not a management screen. The clearest face in the cluster fronts it,
   * since that is the one a person can actually recognise.
   */
  router.get("/unnamed", (req, res) => {
    const person = one<{ id: string; faceCount: number; coverFaceId: string | null }>(
      `SELECT p.id, p.faceCount,
              (SELECT f.id FROM faces f WHERE f.personId = p.id ORDER BY f.score DESC LIMIT 1) AS coverFaceId
         FROM people p
        WHERE p.userId = ? AND p.name = '' AND p.dismissed = 0 AND p.faceCount >= ?
        ORDER BY p.faceCount DESC LIMIT 1`,
      [req.auth!.id, MIN_FACES_TO_ASK],
    );
    if (!person?.coverFaceId) return res.json({ person: null });
    return res.json({ person: { ...person, cropUrl: cropUrl(person.coverFaceId) } });
  });

  // A square crop around one face, for the client to mask into a circle.
  router.get("/faces/:id/crop", async (req, res, next) => {
    try {
      const face = one<{ mediaId: string; box: string }>("SELECT mediaId, box FROM faces WHERE id = ? AND userId = ?", [
        String(req.params.id),
        req.auth!.id,
      ]);
      if (!face) return res.status(404).json({ error: "Face not found." });
      const item = getMediaForUser(face.mediaId, req.auth!.id);
      if (!item) return res.status(404).json({ error: "Face not found." });

      const roots = storageRootsForUser(req.user!);
      // Boxes were recorded against the indexer's working image, so the same
      // pipeline has to run here for the coordinates to mean anything.
      const source =
        item.mediaType === "video"
          ? path.join(roots.thumbs, item.thumbnailPath)
          : path.join(roots.originals, item.storagePath);
      // Through the same slot as thumbnailing: this decodes a full-size
      // original per request, and it is the one sharp call that used to run
      // unbounded — enough concurrent crops would have the box swapping while
      // uploads waited politely in a queue of two.
      const crop = await withDerivativeSlot(async () => {
        const { data, info } = await workingImage(await mediaImage({ file: source, key: libraryKey(req.user!) }));
        const [x, y, width, height] = face.box.split(",").map(Number);
        const region = squareRegion(x, y, width, height, info.width, info.height);
        return await fromRawPixels(data, info.width, info.height)
          .extract(region)
          .resize(FACE_CROP_SIZE, FACE_CROP_SIZE)
          .webp({ quality: 80 })
          .toBuffer();
      });

      res.setHeader("Content-Type", "image/webp");
      setImmutableCache(res);
      return res.send(crop);
    } catch (error) {
      return next(error);
    }
  });

  // Naming a cluster, or dismissing it. An empty name means "do not ask again"
  // rather than "clear the name", because that is the only way the card offers
  // to say no.
  router.patch("/:id", (req, res) => {
    const id = String(req.params.id);
    const person = one<{ id: string }>("SELECT id FROM people WHERE id = ? AND userId = ?", [id, req.auth!.id]);
    if (!person) return res.status(404).json({ error: "Person not found." });

    const name = String(req.body?.name ?? "")
      .trim()
      .slice(0, 60);
    if (!name) {
      run("UPDATE people SET dismissed = 1 WHERE id = ?", [id]);
      return res.json({ ok: true, dismissed: true });
    }
    run("UPDATE people SET name = ?, dismissed = 0 WHERE id = ?", [name, id]);
    return res.json({ ok: true, name });
  });

  return router;
}

function cropUrl(faceId: string | null) {
  return faceId ? `/api/people/faces/${faceId}/crop` : null;
}

/**
 * Grows a face box into a padded square that still fits inside the image.
 *
 * A box running off the edge is normal — the detector predicts beyond the frame
 * and people stand at the edge of photos — so every value is clamped. sharp
 * throws on a region that leaves the image, which would turn a portrait at the
 * edge of a photo into a 500.
 */
export function squareRegion(
  x: number,
  y: number,
  width: number,
  height: number,
  imageWidth: number,
  imageHeight: number,
) {
  const centreX = x + width / 2;
  const centreY = y + height / 2;
  // Never larger than the image, or the clamped result would not be square.
  const side = Math.min(Math.max(width, height) * (1 + FACE_CROP_PADDING), imageWidth, imageHeight);
  const left = Math.min(Math.max(Math.round(centreX - side / 2), 0), imageWidth - Math.round(side));
  const top = Math.min(Math.max(Math.round(centreY - side / 2), 0), imageHeight - Math.round(side));
  return { left, top, width: Math.round(side), height: Math.round(side) };
}
