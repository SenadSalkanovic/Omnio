// `npm run build`, with the one environment fix the AppImage needs.
//
// linuxdeploy bundles its own `strip`, and it is older than the `.relr.dyn`
// sections in current system libraries (Arch/CachyOS), so stripping fails and
// takes the whole AppImage bundle with it. NO_STRIP skips it; nothing else
// reads the variable, so it is safe to set everywhere.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { appName } from "../scripts/branding.mjs";

// Invoke the installed JS CLI directly so names and paths never pass through a shell.
const { status } = spawnSync(
  process.execPath,
  [
    createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js"),
    "build",
    ...process.argv.slice(2),
    "--config",
    JSON.stringify({ productName: appName }),
  ],
  {
    cwd: import.meta.dirname,
    stdio: "inherit",
    env: { ...process.env, NO_STRIP: "1" },
  },
);
process.exit(status ?? 1);
