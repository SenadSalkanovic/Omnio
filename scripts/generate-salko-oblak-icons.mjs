import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { appIconPath } from "./branding.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = appIconPath;
const res = path.join(root, "app", "src", "main", "res");
const densities = [
  ["mipmap-mdpi", 48],
  ["mipmap-hdpi", 72],
  ["mipmap-xhdpi", 96],
  ["mipmap-xxhdpi", 144],
  ["mipmap-xxxhdpi", 192],
];

const svg = await fs.readFile(source);
await fs.mkdir(path.join(res, "drawable-nodpi"), { recursive: true });
await sharp(svg)
  .resize(1024, 1024)
  .png()
  .toFile(path.join(res, "drawable-nodpi", "salko_oblak_launcher.png"));

for (const [dir, size] of densities) {
  const outDir = path.join(res, dir);
  await fs.mkdir(outDir, { recursive: true });
  const buffer = await sharp(svg).resize(size, size).webp({ quality: 92 }).toBuffer();
  await fs.writeFile(path.join(outDir, "ic_launcher.webp"), buffer);
  await fs.writeFile(path.join(outDir, "ic_launcher_round.webp"), buffer);
}
