// `npm run build`, with the one environment fix the AppImage needs.
//
// linuxdeploy bundles its own `strip`, and it is older than the `.relr.dyn`
// sections in current system libraries (Arch/CachyOS), so stripping fails and
// takes the whole AppImage bundle with it. NO_STRIP skips it; nothing else
// reads the variable, so it is safe to set everywhere.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { appName } from "../scripts/branding.mjs";

const targetIndex = process.argv.indexOf("--target");
const target = targetIndex < 0 ? "" : process.argv[targetIndex + 1];
if (target && !/^[a-z0-9_-]+$/i.test(target)) throw new Error("Invalid build target");
const releaseDir = path.join(import.meta.dirname, "src-tauri", "target", target || "", "release");
// Tauri copies resources into this generated directory without deleting files
// removed from the source stage.
fs.rmSync(path.join(releaseDir, "server-app"), { recursive: true, force: true });

// Tauri also reuses these AppImage working directories.
if (process.argv.length === 2 || process.argv.some((arg) => arg.includes("appimage"))) {
  for (const generated of [
    path.join(releaseDir, "bundle", "appimage_deb"),
    path.join(releaseDir, "bundle", "appimage", path.basename(`${appName} Server.AppDir`)),
  ])
    fs.rmSync(generated, { recursive: true, force: true });
}

// Invoke the installed JS CLI directly so names and paths never pass through a shell.
const { status } = spawnSync(
  process.execPath,
  [
    createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js"),
    "build",
    ...process.argv.slice(2),
    "--config",
    JSON.stringify({ productName: `${appName} Server` }),
  ],
  {
    cwd: import.meta.dirname,
    stdio: "inherit",
    env: { ...process.env, NO_STRIP: "1" },
  },
);
process.exit(status ?? 1);
