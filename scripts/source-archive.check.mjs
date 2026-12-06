import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSourceArchive } from "./source-archive.mjs";

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "omnio-source-check-"));
try {
  for (const file of [
    "LICENSE",
    ".env.example",
    ".env",
    "local.properties",
    "server/src/index.ts",
    "server/.env",
    "server/key.pem",
    "server/file-recovery-key",
    "server/test-data.omnio-file-key",
    "admin/omnio-file-recovery-key.txt",
    "desktop/node_modules/secret.txt",
    "desktop/src-tauri/target/private.txt",
    "desktop/src-tauri/tauri.conf.json",
    "scripts/build-web.mjs",
    ".github/workflows/checks.yml",
    ".agents/skills/omnio-sync/SKILL.md",
    "android-server/build.gradle.kts",
    "android-server/tools/stage.sh",
    "android-server/tools/__pycache__/stage-native.cpython-313.pyc",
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
    ".agents/skills/omnio-sync/SKILL.md",
    "android-server/build.gradle.kts",
    "android-server/tools/stage.sh",
  ])
    assert.ok(contents.includes(`omnio/${file}\n`), `missing source: ${file}`);
  assert.doesNotMatch(contents, /node_modules|target\/|__pycache__|local\.properties|key\.pem|\/\.env\n/);
  assert.doesNotMatch(contents, /release\.properties|DEPLOYMENT_local\.md|login\.(png|jpg)/);
  assert.doesNotMatch(contents, /file-recovery-key|omnio-file-key/);
  console.log("source archive check passed");
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
