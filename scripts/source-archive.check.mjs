import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSourceArchive } from "./source-archive.mjs";

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "oblaknest-source-check-"));
try {
  for (const file of [
    "LICENSE",
    ".env.example",
    ".env",
    "local.properties",
    "server/src/index.ts",
    "server/.env",
    "server/key.pem",
    "desktop/node_modules/secret.txt",
    "desktop/src-tauri/target/private.txt",
    "desktop/src-tauri/tauri.conf.json",
    "scripts/build-web.mjs",
    ".github/workflows/checks.yml",
    "app/src/release.properties",
    "branding/login.png",
    "docs/DEPLOYMENT_local.md",
    "web/public/images/login.jpg",
  ]) {
    const target = path.join(temp, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file);
  }
  const archive = path.join(temp, "source.tar.gz");
  await createSourceArchive(archive, temp);
  const contents = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
  for (const file of [
    "LICENSE",
    ".env.example",
    "server/src/index.ts",
    "desktop/src-tauri/tauri.conf.json",
    "scripts/build-web.mjs",
    ".github/workflows/checks.yml",
  ])
    assert.ok(contents.includes(`oblaknest/${file}\n`), `missing source: ${file}`);
  assert.doesNotMatch(contents, /node_modules|target\/|local\.properties|key\.pem|\/\.env\n/);
  assert.doesNotMatch(contents, /release\.properties|DEPLOYMENT_local\.md|login\.(png|jpg)/);
  console.log("source archive check passed");
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
