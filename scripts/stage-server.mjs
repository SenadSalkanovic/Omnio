// Assembles desktop-server/src-tauri/server-app/ — everything the installed app needs
// to host the cloud on a PC with no Node, no toolchain and no checkout:
//
//   node(.exe)      the runtime, downloaded and checksummed from nodejs.org
//   server/ admin/  the source, run through tsx exactly as `npm run server` does
//   web/dist/       the built web app
//   node_modules/   copied from the repo, because better-sqlite3, sharp and
//                   onnxruntime-node are native: what has to ship is the compiled
//                   tree, and the one that has been running here is known good.
//                   Run `npm ci` at the repo root before packaging.
//
// Everything in here is platform-specific. Normally that means building each
// installer on the OS it targets; STAGE_TARGET=win32 is the exception, and
// stages a Windows bundle from Linux by installing the module tree for Windows
// rather than copying this machine's. Tauri copies the directory in as a
// resource (tauri.conf.json), and desktop-server/src-tauri/src/server.rs runs
// it from there.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stage = path.join(repoRoot, "desktop-server", "src-tauri", "server-app");

// Which OS the bundle is *for*. Defaults to this machine; STAGE_TARGET=win32
// cross-stages a Windows bundle from Linux (see README, "Packaging the desktop apps").
const target = process.env.STAGE_TARGET || process.platform;
const cross = target !== process.platform;

// The same major as the Node running this script, because the module tree is
// resolved against that ABI: a mismatch is a dlopen failure the moment the
// server starts. The latest-vN.x directory always exists and its
// SHASUMS256.txt names the exact files it holds — so the patch version never
// goes stale here, and the checksum arrives in the same fetch.
const NODE_BASE = `https://nodejs.org/dist/latest-v${process.versions.node.split(".")[0]}.x`;
const ARCHIVE = {
  win32: /^(\w{64})\s+(node-v[\d.]+-win-x64\.zip)$/m,
  linux: /^(\w{64})\s+(node-v[\d.]+-linux-x64\.tar\.xz)$/m,
  darwin: /^(\w{64})\s+(node-v[\d.]+-darwin-arm64\.tar\.gz)$/m,
}[target];

if (!ARCHIVE) {
  console.error(`No bundled Node for ${target}. Target Windows, Linux or macOS.`);
  process.exit(1);
}

const webDist = path.join(repoRoot, "web", "dist");
if (!(await exists(path.join(webDist, "index.html")))) {
  console.error("web/dist is missing — run `npm run build:web` first.");
  process.exit(1);
}
// The compiled native module is the one thing a fresh `npm ci` can silently
// skip (npm blocks install scripts it has not been told to trust), and the
// server cannot open its database without it. Irrelevant when cross-staging:
// that path installs its own tree for the target instead.
const modules = path.join(repoRoot, "node_modules");
if (!cross && !(await exists(path.join(modules, "better-sqlite3/build/Release/better_sqlite3.node")))) {
  console.error("node_modules is missing or unbuilt — run `npm ci` at the repo root first.");
  process.exit(1);
}

await fsp.rm(stage, { recursive: true, force: true });
await fsp.mkdir(stage, { recursive: true });
await fsp.writeFile(path.join(stage, ".gitkeep"), "");

// package.json comes along for its "type": "module" — without it every import
// in server/ is read as CommonJS.
for (const entry of [
  "server",
  "admin",
  "package.json",
  "package-lock.json",
  "tsconfig.node.json",
  "LICENSE",
  "COPYRIGHT",
  "THIRD_PARTY_NOTICES.md",
  "TRADEMARKS.md",
  "licenses",
]) {
  await fsp.cp(path.join(repoRoot, entry), path.join(stage, entry), { recursive: true });
}
await fsp.cp(webDist, path.join(stage, "web", "dist"), { recursive: true });

if (cross) {
  // This machine's node_modules is all Linux binaries, so it cannot come
  // along. npm re-resolves the same lockfile for the target instead: --os/--cpu
  // pick sharp's win32 package, and npm_config_platform/arch are what
  // better-sqlite3's prebuild-install reads.
  console.log(`installing node_modules for ${target}…`);
  await fsp.cp(path.join(repoRoot, "package-lock.json"), path.join(stage, "package-lock.json"));
  run("npm", ["ci", "--os", target, "--cpu", "x64"], stage, {
    npm_config_platform: target,
    npm_config_arch: "x64",
  });
} else {
  console.log("copying node_modules…");
  await fsp.cp(modules, path.join(stage, "node_modules"), { recursive: true, verbatimSymlinks: true });
}

// sharp installs fallbacks for other libc/platform combinations. They are
// unusable in this bundle, and linuxdeploy treats their binaries as if they
// belonged to the target system (for example, looking for musl on glibc).
const targetArch = target === "darwin" ? "arm64" : "x64";
const sharpTarget = `${target}-${targetArch}`;
for (const entry of await fsp.readdir(path.join(stage, "node_modules", "@img"))) {
  if (entry.startsWith("sharp-") && !entry.endsWith(sharpTarget)) {
    await fsp.rm(path.join(stage, "node_modules", "@img", entry), { recursive: true, force: true });
  }
}

// onnxruntime-node ships every platform's runtime in one package — hundreds of
// megabytes of binaries for machines this bundle will never run on.
const onnxBin = path.join(stage, "node_modules", "onnxruntime-node", "bin", "napi-v6");
for (const platform of await fsp.readdir(onnxBin).catch(() => [])) {
  if (platform !== target) {
    await fsp.rm(path.join(onnxBin, platform), { recursive: true, force: true });
    continue;
  }
  for (const arch of await fsp.readdir(path.join(onnxBin, platform)).catch(() => [])) {
    if (arch !== targetArch) {
      await fsp.rm(path.join(onnxBin, platform, arch), { recursive: true, force: true });
      continue;
    }
    // The GPU execution providers are another 300 MB and are dead weight without
    // a CUDA install on the host. Inference here runs on the CPU.
    for (const file of await fsp.readdir(path.join(onnxBin, platform, arch)).catch(() => [])) {
      if (/_providers_(cuda|tensorrt)\./.test(file)) {
        await fsp.rm(path.join(onnxBin, platform, arch, file), { force: true });
      }
    }
  }
}

// Keep the documented external dependency out of every application bundle.
const forbiddenFfmpegPackage = path.join(stage, "node_modules", "ffmpeg-static");
if (await exists(forbiddenFfmpegPackage)) {
  console.error("Refusing to package ffmpeg-static. FFmpeg must remain an external system dependency.");
  process.exit(1);
}

await fetchNode();

console.log(`staged ${path.relative(repoRoot, stage)} for ${target}`);

async function fetchNode() {
  console.log(`fetching Node from ${NODE_BASE}…`);
  const sums = await (await get(`${NODE_BASE}/SHASUMS256.txt`)).text();
  const match = sums.match(ARCHIVE);
  if (!match) throw new Error("No matching Node build in SHASUMS256.txt");
  const [, expected, file] = match;

  const archive = path.join(stage, file);
  const body = Buffer.from(await (await get(`${NODE_BASE}/${file}`)).arrayBuffer());
  const actual = crypto.createHash("sha256").update(body).digest("hex");
  // A tampered runtime would run as the server, with the server's data. Refuse.
  if (actual !== expected) throw new Error(`Checksum mismatch for ${file}`);
  await fsp.writeFile(archive, body);

  // Extract the lot and pick the one file out afterwards: the tars disagree
  // about glob patterns. Windows' own `tar` is bsdtar and reads zip; GNU tar
  // (Linux) does not, so cross-staging the Windows runtime needs a real
  // unzipper.
  if (file.endsWith(".zip") && process.platform !== "win32") {
    const [unzipper, flags] = spawnSync("bsdtar", ["--version"]).status === 0 ? ["bsdtar", "-xf"] : ["unzip", "-q"];
    run(unzipper, [flags, file], stage);
  } else {
    run("tar", ["-xf", file], stage);
  }
  await fsp.rm(archive);
  const unpacked = path.join(stage, file.replace(/\.(tar\.xz|tar\.gz|zip)$/, ""));
  await fsp.copyFile(path.join(unpacked, "LICENSE"), path.join(stage, "licenses", "NODE-LICENSE.txt"));
  const binary = target === "win32" ? ["node.exe"] : ["bin", "node"];
  await fsp.rename(path.join(unpacked, ...binary), path.join(stage, binary.at(-1)));
  await fsp.rm(unpacked, { recursive: true, force: true });
  if (target !== "win32") await fsp.chmod(path.join(stage, "node"), 0o755);
  if (cross) await verifyCrossNatives();
  else verifyNatives(path.join(stage, binary.at(-1)));
}

// The one thing that cannot be checked by reading the file list: whether the
// runtime we just downloaded can actually load the compiled modules we just
// copied. Without this, an ABI mismatch ships and only shows up as a server
// that refuses to start on the user's machine.
function verifyNatives(node) {
  const check = spawnSync(
    node,
    [
      "-e",
      "import('better-sqlite3').then((m) => new m.default(':memory:').close()).then(() => import('sharp')).then(() => import('onnxruntime-node'))",
    ],
    { cwd: stage, encoding: "utf8" },
  );
  if (check.status !== 0) {
    console.error(`the bundled Node cannot load the native modules:\n${check.stderr}`);
    process.exit(1);
  }
  console.log("bundled Node loads better-sqlite3, sharp and onnxruntime-node");
}

// The cross-staged equivalent: a Windows binary cannot be executed here, so
// check the thing that actually goes wrong instead. better-sqlite3's install
// falls back to a source build when no prebuild matches, which would leave a
// Linux .so sitting where the server expects a DLL — and every one of these is
// a PE file ("MZ") when the tree really was resolved for Windows.
async function verifyCrossNatives() {
  // sharp's binary carries its version in the filename, so find it rather than
  // spell it out and go stale on the next bump.
  const sharpLib = path.join(stage, `node_modules/@img/sharp-${target}-x64/lib`);
  const sharpBinary = (await fsp.readdir(sharpLib).catch(() => [])).find((entry) => entry.endsWith(".node"));
  const required = [
    path.join(stage, "node_modules/better-sqlite3/build/Release/better_sqlite3.node"),
    sharpBinary ? path.join(sharpLib, sharpBinary) : sharpLib,
    path.join(onnxBin, target, targetArch, "onnxruntime_binding.node"),
  ];
  for (const absolute of required) {
    const relative = path.relative(stage, absolute);
    const handle = await fsp.open(absolute).catch(() => null);
    if (!handle) {
      console.error(`the staged tree is missing ${relative}`);
      process.exit(1);
    }
    const { buffer } = await handle.read(Buffer.alloc(2), 0, 2, 0);
    await handle.close();
    if (buffer.toString("latin1") !== "MZ") {
      console.error(`${relative} is not a Windows binary — the install fell back to a source build.`);
      process.exit(1);
    }
  }
  console.log("staged natives are Windows binaries");
}

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} → ${response.status}`);
  return response;
}

function run(command, args, cwd, env) {
  const { status } = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (status !== 0) {
    console.error(`${command} ${args.join(" ")} failed`);
    process.exit(status ?? 1);
  }
}

async function exists(entry) {
  return await fsp.stat(entry).then(
    () => true,
    () => false,
  );
}
