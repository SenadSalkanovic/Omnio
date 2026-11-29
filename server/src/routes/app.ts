import { Router } from "express";
import { appUpdateRoot } from "../config.js";
import { getAppUpdate } from "../repositories.js";
import { sendStoredFile } from "../storage.js";

export function createAppRouter() {
  const router = Router();

  // The client offers the update whenever this version differs from the one it
  // is running — higher or not.
  router.get("/update", (_req, res) => {
    const update = getAppUpdate();
    if (!update) {
      return res.json({ available: false });
    }
    return res.json({
      available: true,
      versionCode: Number(update.versionCode),
      versionName: update.versionName,
      notes: update.notes,
      sizeBytes: Number(update.sizeBytes),
      checksum: update.checksum,
      downloadUrl: "/api/app/update/download",
    });
  });

  router.get("/update/download", (req, res) => {
    const update = getAppUpdate();
    if (!update) {
      return res.status(404).json({ error: "No update available." });
    }
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", `attachment; filename="gallery-${update.versionCode}.apk"`);
    return sendStoredFile(req, res, appUpdateRoot, update.storagePath);
  });

  return router;
}
