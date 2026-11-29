// Builds the Tauri frontend.
//
// The gallery UI is not reimplemented here — it *is* the web app. This script
// runs the repo's existing web build (scripts/build-web.mjs) and copies its
// output into desktop/dist, then drops the desktop-only sync pane alongside it.
// web/public is never modified, and web/dist is never written to by us.
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appNameHtml } from "../scripts/branding.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const webDist = path.join(repoRoot, "web", "dist");
const distDir = path.join(here, "dist");
const uiDir = path.join(here, "ui");

const built = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build-web.mjs")], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (built.status !== 0) {
  console.error("web build failed — cannot assemble the desktop frontend.");
  process.exit(built.status ?? 1);
}

await fsp.rm(distDir, { recursive: true, force: true });
await fsp.cp(webDist, distDir, { recursive: true });

// The desktop window loads index.html straight off disk via Tauri's asset
// protocol, never through the Node server, so server/src/branding.ts's
// renderBrandedHtml never runs on it — template the placeholder here instead.
const indexHtmlPath = path.join(distDir, "index.html");
const indexHtml = await fsp.readFile(indexHtmlPath, "utf8");
await fsp.writeFile(
  indexHtmlPath,
  indexHtml.replaceAll("{{APP_NAME}}", () => appNameHtml),
);

// The sync pane is plain HTML/CSS/JS: withGlobalTauri exposes window.__TAURI__,
// so it needs no bundler and no npm dependencies.
for (const file of await fsp.readdir(uiDir)) {
  await fsp.copyFile(path.join(uiDir, file), path.join(distDir, file));
}

console.log(`desktop frontend assembled in ${path.relative(repoRoot, distDir)}`);
