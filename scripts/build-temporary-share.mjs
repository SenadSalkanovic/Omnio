import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "build", "temporary-share");
await fs.mkdir(output, { recursive: true });
await build({
  entryPoints: {
    server: path.join(root, "server/src/temporaryShareServer.ts"),
    cleanup: path.join(root, "server/src/temporaryShareCleanup.ts"),
  },
  outdir: output,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  metafile: true,
}).then(async (result) => {
  if (
    Object.keys(result.metafile.inputs).some((name) => /server\/src\/(?:db|config|auth|repositories)\.ts$/.test(name))
  ) {
    throw new Error("The isolated share reader must not import the main app's private modules.");
  }
});
await fs.cp(path.join(root, "temporary-share/public"), path.join(output, "public"), { recursive: true });
await build({
  entryPoints: [path.join(root, "temporary-share/public/app.js"), path.join(root, "temporary-share/public/style.css")],
  outdir: path.join(output, "public"),
  bundle: true,
  format: "esm",
  minify: true,
  legalComments: "eof",
});
console.log("Built isolated temporary share reader, janitor and shared Gallery appearance.");
