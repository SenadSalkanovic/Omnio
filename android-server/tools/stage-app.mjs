import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import sharp from "sharp";

const root = fileURLToPath(new URL("../../", import.meta.url));
const [out, stage] = process.argv.slice(2).map((value) => path.resolve(value));
await fs.mkdir(stage, { recursive: true });
await fs.mkdir(path.join(out, "assets"), { recursive: true });
for (const name of ["package.json", "package-lock.json", "LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md"]) {
  await fs.copyFile(path.join(root, name), path.join(stage, name));
}
execFileSync("npm", ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts"], { cwd: stage, stdio: "inherit" });
await fs.rm(path.join(stage, "node_modules/.bin"), { recursive: true, force: true });
await fs.rm(path.join(stage, "node_modules/onnxruntime-node/bin"), { recursive: true, force: true });
await fs.cp(path.join(root, "web/dist"), path.join(stage, "web/dist"), { recursive: true });
await fs.cp(path.join(root, "admin/public"), path.join(stage, "admin/public"), { recursive: true });
const galleryHtml = path.join(stage, "web/dist/index.html");
await fs.writeFile(galleryHtml, (await fs.readFile(galleryHtml, "utf8"))
  .replace('<html lang="en">', '<html lang="en" data-palette="monochrome">'));
const adminStyles = path.join(stage, "admin/public/styles.css");
await fs.writeFile(adminStyles, (await fs.readFile(adminStyles, "utf8")).replace(/#([\da-f]{6})(?![\da-f])/gi, (_, rgb) => {
  const value = Math.round([0.2126, 0.7152, 0.0722].reduce((sum, weight, index) =>
    sum + weight * parseInt(rgb.slice(index * 2, index * 2 + 2), 16), 0));
  return "#" + value.toString(16).padStart(2, "0").repeat(3);
}));
await fs.mkdir(path.join(stage, "web/default-icons"), { recursive: true });
for (const name of ["icon-192.png", "icon-512.png", "icon-maskable-512.png"]) {
  await sharp(path.join(stage, "web/dist/icons", name)).greyscale().png().toFile(path.join(stage, "web/default-icons", name));
}
await fs.cp(path.join(root, "licenses"), path.join(stage, "licenses"), { recursive: true });
await fs.mkdir(path.join(stage, "scripts"), { recursive: true });
for (const name of ["fetch-models.mjs", "branding.mjs"]) {
  await fs.copyFile(path.join(root, "scripts", name), path.join(stage, "scripts", name));
}
await fs.copyFile(path.join(root, "android-server/tools/start.mjs"), path.join(stage, "start.mjs"));
await fs.writeFile(path.join(stage, "fonts.conf"),
  '<?xml version="1.0"?><fontconfig><dir>/system/fonts</dir></fontconfig>');
await build({
  absWorkingDir: root,
  entryPoints: [
    "admin/server.ts",
    ...(await fs.readdir(path.join(root, "server/src"), { recursive: true }))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".check.ts"))
      .map((name) => `server/src/${name}`),
  ],
  outbase: root,
  outdir: stage,
  format: "esm",
  platform: "node",
  target: "node24",
});
execFileSync("bsdtar", ["-cf", path.join(out, "assets/runtime.zip"), "--format", "zip", "."],
  { cwd: stage, stdio: "inherit" });
