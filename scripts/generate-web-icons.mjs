// Regenerates the web app's favicon/PWA icons from APP_ICON. web/public/icons
// is the source of truth; build-web.mjs copies it into web/dist verbatim.
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { appIconPath, repoRoot } from "./branding.mjs";

const iconsDir = path.join(repoRoot, "web", "public", "icons");
const sizes = [
  ["icon-192.png", 192],
  ["icon-512.png", 512],
  ["icon-maskable-512.png", 512],
];

await fs.mkdir(iconsDir, { recursive: true });
const source = await fs.readFile(appIconPath);
await Promise.all(
  sizes.map(([file, size]) => sharp(source).resize(size, size).png().toFile(path.join(iconsDir, file))),
);
