import type { NextFunction, Request, Response } from "express";
import { getAlbumById, getContributorByToken } from "./repositories.js";

// Resolves an approved contributor from their personal token (X-Album-Token)
// and the album it belongs to. Pending/revoked tokens are rejected.
export function requireContributor(req: Request, res: Response, next: NextFunction) {
  const token = String(req.header("x-album-token") || "").trim();
  const contributor = token ? getContributorByToken(token) : null;
  if (!contributor) {
    return res.status(401).json({ error: "Album access required." });
  }
  if (contributor.status !== "approved") {
    return res.status(403).json({ error: "Access is not approved.", status: contributor.status });
  }
  const album = getAlbumById(contributor.albumId);
  if (!album) {
    return res.status(404).json({ error: "Album not found." });
  }
  req.album = album;
  req.contributor = contributor;
  return next();
}
