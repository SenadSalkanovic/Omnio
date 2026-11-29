// Stage a minimal chroot from the exact Node runtime used to build/test the app.
import fs from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux" || !process.argv[2])
  throw new Error("Usage: node scripts/stage-share-runtime.mjs <new-root-directory>");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const destination = path.resolve(process.argv[2]);
await fs.mkdir(destination, { recursive: false }); // Refuse to merge with an old or arbitrary directory.
for (const directory of ["runtime/bin", "runtime/lib", "app", "shares", "dev", "proc", "tmp"])
  await fs.mkdir(path.join(destination, directory), { recursive: true });
await fs.copyFile(process.execPath, path.join(destination, "runtime/bin/node"));
await fs.chmod(path.join(destination, "runtime/bin/node"), 0o755);
const dependencies = execFileSync("ldd", [process.execPath], { encoding: "utf8" });
if (dependencies.includes("not found")) throw new Error("Node runtime has missing shared libraries.");
for (const dependency of new Set(dependencies.match(/\/[^\s()]+/g) || [])) {
  const source = path.resolve(dependency);
  for (const target of [path.join(destination, source), path.join(destination, "runtime/lib", path.basename(source))]) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(source, target);
  }
}
await fs.cp(path.join(root, "build/temporary-share"), path.join(destination, "app"), { recursive: true });
console.log("Staged minimal share runtime.");
