import bcrypt from "bcryptjs";
import { Router } from "express";
import { clearMediaCookie, loginRateLimit, requireUser, setMediaCookie, signUserToken } from "../auth.js";
import { run } from "../db.js";
import { getUserByUsername, publicUser } from "../repositories.js";

export function createAuthRouter() {
  const router = Router();

  router.post("/auth/login", loginRateLimit, async (req, res) => {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const newPassword = String(req.body?.newPassword || "");
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required." });
    }

    let user = getUserByUsername(username);
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: "Invalid username or password." });
    }
    if (user.mustChangePassword) {
      if (!newPassword) {
        return res.status(409).json({
          error: "Choose a new password to finish signing in.",
          passwordChangeRequired: true,
        });
      }
      if (newPassword === password) {
        return res.status(400).json({
          error: "Your new password must differ from the temporary password.",
          passwordChangeRequired: true,
        });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({
          error: "Your new password must contain at least 8 characters.",
          passwordChangeRequired: true,
        });
      }
      if (bcrypt.truncates(newPassword)) {
        return res.status(400).json({
          error: "Your new password must not exceed 72 UTF-8 bytes.",
          passwordChangeRequired: true,
        });
      }
      const changed = run(
        `UPDATE users SET passwordHash = ?, mustChangePassword = 0, tokenVersion = tokenVersion + 1
         WHERE id = ? AND mustChangePassword = 1 AND passwordHash = ?`,
        [await bcrypt.hash(newPassword, 12), user.id, user.passwordHash],
      );
      if (changed.changes !== 1) {
        return res.status(409).json({ error: "Temporary password changed. Start signing in again." });
      }
      user = getUserByUsername(username)!;
    }

    const token = signUserToken(user);
    // Read-only media cookie so browser <img>/<video> URLs authenticate and
    // cache without header plumbing. requireAllowedDevice already validated
    // this device id.
    setMediaCookie(res, user, String(req.header("x-device-id") || "").trim());
    return res.json({ token, user: publicUser(user) });
  });

  router.post("/auth/logout", (_req, res) => {
    clearMediaCookie(res);
    return res.json({ ok: true });
  });

  router.get("/me", requireUser, (req, res) => {
    const user = req.user!;
    return res.json({ user: publicUser(user) });
  });

  return router;
}
