import { build } from "esbuild";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "./generate-web-icons.mjs";
import "./generate-appearance.mjs";

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), "..");
const publicDir = path.join(root, "web", "public");
const distDir = path.join(root, "web", "dist");

await fsp.rm(distDir, { recursive: true, force: true });
await fsp.mkdir(distDir, { recursive: true });

const jsEntries = ["app.js", "share.js"];
const cssEntries = ["styles.css", "share.css", "redesign.css", "appearance.css", "temporary-shares.css"];

await Promise.all([
  ...jsEntries.map((file) =>
    build({
      entryPoints: [path.join(publicDir, file)],
      outfile: path.join(distDir, file),
      bundle: true,
      format: "esm",
      minify: true,
      sourcemap: false,
      legalComments: "eof",
    }),
  ),
  ...cssEntries.map((file) =>
    build({
      entryPoints: [path.join(publicDir, file)],
      outfile: path.join(distDir, file),
      bundle: true,
      minify: true,
      sourcemap: false,
      legalComments: "eof",
    }),
  ),
]);

// Static assets copied verbatim.
const staticFiles = [
  "index.html",
  "share.html",
  "source.html",
  "manifest.webmanifest",
  "sw.js",
  "theme-boot.js",
  "appearance-data.js",
  "robots.txt",
];
await Promise.all(staticFiles.map((file) => fsp.copyFile(path.join(publicDir, file), path.join(distDir, file))));

// PWA icons.
await fsp.cp(path.join(publicDir, "icons"), path.join(distDir, "icons"), { recursive: true });
