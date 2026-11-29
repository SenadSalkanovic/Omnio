// Builds the Tauri frontend: the server pane, and nothing else.
//
// No bundler and no npm dependencies — withGlobalTauri exposes window.__TAURI__
// and server.css is standalone, so ui/ is copied in as-is. The web app is not
// part of this app at all (that is desktop/); the only borrowed file is the
// icon, so the window has the same mark as the rest of the product.
import fsp from "node:fs/promises";
import path from "node:path";
import "../scripts/generate-appearance.mjs";
import { appNameHtml } from "../scripts/branding.mjs";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "..");
const distDir = path.join(here, "dist");

await fsp.rm(distDir, { recursive: true, force: true });
await fsp.cp(path.join(here, "ui"), distDir, { recursive: true });

// The window loads server.html straight off disk via Tauri's asset protocol,
// so template the placeholder here instead (mirrors desktop/build-ui.mjs).
const serverHtmlPath = path.join(distDir, "server.html");
const serverHtml = await fsp.readFile(serverHtmlPath, "utf8");
await fsp.writeFile(
  serverHtmlPath,
  serverHtml.replaceAll("{{APP_NAME}}", () => appNameHtml),
);
await fsp.mkdir(path.join(distDir, "icons"), { recursive: true });
await fsp.copyFile(
  path.join(repoRoot, "web", "public", "icons", "icon-192.png"),
  path.join(distDir, "icons", "icon-192.png"),
);

console.log(`server frontend assembled in ${path.relative(repoRoot, distDir)}`);

for (const file of ["appearance.css", "appearance-tokens.css", "appearance-themes.css", "appearance-data.js", "theme-boot.js"]) {
  await fsp.copyFile(path.join(repoRoot, "web", "public", file), path.join(distDir, file));
}
