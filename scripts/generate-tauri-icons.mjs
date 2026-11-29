// Regenerates both Tauri apps' bundle icons (icons/*.png, .ico, .icns) from
// APP_ICON via the `tauri icon` CLI, which each app already depends on
// through @tauri-apps/cli.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { appIconPath, repoRoot } from "./branding.mjs";

for (const app of ["desktop", "desktop-server"]) {
  console.log(`\n==> ${app} icons`);
  const cli = createRequire(path.join(repoRoot, app, "package.json")).resolve("@tauri-apps/cli/tauri.js");
  const { status } = spawnSync(process.execPath, [cli, "icon", appIconPath], {
    cwd: path.join(repoRoot, app),
    stdio: "inherit",
  });
  if (status !== 0) {
    console.error(`tauri icon failed for ${app}`);
    process.exit(status ?? 1);
  }
}
