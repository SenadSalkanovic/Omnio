import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceEntries = [
  "LICENSE",
  "COPYRIGHT",
  "THIRD_PARTY_NOTICES.md",
  "TRADEMARKS.md",
  "README.md",
  "CONTRIBUTING.md",
  ".env.example",
  ".npmrc",
  ".nvmrc",
  ".gitignore",
  ".gitattributes",
  ".agents/skills/omnio-sync",
  ".github",
  ".gitlab-ci.yml",
  "package.json",
  "package-lock.json",
  "tsconfig.node.json",
  "build.gradle.kts",
  "settings.gradle.kts",
  "gradle.properties",
  "gradlew",
  "gradlew.bat",
  "gradle",
  "app/build.gradle.kts",
  "app/proguard-rules.pro",
  "app/src",
  "android-server/README.md",
  "android-server/build.gradle.kts",
  "android-server/src",
  "android-server/tools",
  "server",
  "admin",
  "web/public",
  "temporary-share",
  "web/checks",
  "desktop",
  "desktop-server",
  "scripts",
  "deploy",
  "docs",
  "branding",
  "licenses",
];
const excluded = new Set([
  "node_modules",
  "target",
  "build",
  "dist",
  "server-app",
  "gen",
  ".gradle",
  ".git",
  "superpowers",
  ".codegraph",
  ".claude",
  ".hallmark",
  ".playwright-mcp",
  "__pycache__",
  "file-recovery-key",
  "omnio-file-recovery-key.txt",
]);
const privatePaths = new Set([
  "branding/New folder",
  "branding/login.png",
  "branding/salko_oblak_logo.png",
  "branding/salko_oblak_logo.svg",
  "branding/salkospace.png",
  "docs/WEB_REDESIGN.md",
  "docs/WEB_SERVER_REBUILD_PLAN.md",
  "web/public/images/login.jpg",
  "web/public/images/landscape.jpg",
]);

export async function createSourceArchive(destination, root = repoRoot) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "omnio-source-"));
  try {
    const source = path.join(temp, "omnio");
    await fs.mkdir(source);
    for (const entry of sourceEntries) {
      const input = path.join(root, entry);
      if (!(await fs.stat(input).catch(() => null))) continue;
      await fs.cp(input, path.join(source, entry), {
        recursive: true,
        filter: async (candidate) => {
          const name = path.basename(candidate);
          const relative = path.relative(root, candidate).split(path.sep).join("/");
          return (
            !excluded.has(name) &&
            !privatePaths.has(relative) &&
            !/^docs\/DEPLOYMENT_.*\.md$/.test(relative) &&
            !(await fs.lstat(candidate)).isSymbolicLink() &&
            (!name.startsWith(".env") || name === ".env.example") &&
            !name.endsWith(".omnio-file-key") &&
            !/^(?:local|release|keystore)\.properties$/.test(name) &&
            !/\.(?:jks|keystore|p12|pfx|pem|key|kdbx|sqlite3?(?:-\w+)?|db(?:-\w+)?|apk|aab|apks|exe|dll|deb|msi|appimage|tar\.gz|part|log)$/i.test(name)
          );
        },
      });
    }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    execFileSync("tar", ["-czf", path.resolve(destination), "-C", temp, "omnio"]);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await createSourceArchive(path.join(repoRoot, "build", "source.tar.gz"));
}
