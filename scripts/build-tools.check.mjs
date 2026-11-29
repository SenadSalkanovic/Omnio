import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appName = 'OblakNest $(touch /tmp/oblaknest-injected) `echo BAD` " & $&';
for (const file of ["desktop/build.mjs", "desktop-server/build.mjs", "scripts/generate-tauri-icons.mjs"]) {
  const calls = [];
  const context = vm.createContext({
    process: {
      ...process,
      argv: [process.execPath, file, "--bundles", "deb,appimage"],
      exit: (code) => assert.equal(code, 0),
    },
    console,
  });
  const module = new vm.SourceTextModule(await fs.readFile(path.join(root, file), "utf8"), {
    context,
    initializeImportMeta(meta) {
      meta.url = new URL(file, `file://${root}/`).href;
      meta.dirname = path.dirname(path.join(root, file));
    },
  });
  await module.link((specifier) => {
    const exports =
      specifier === "node:child_process"
        ? {
            spawnSync: (...args) => {
              calls.push(args);
              return { status: 0 };
            },
          }
        : specifier === "node:fs"
          ? { default: { rmSync() {} } }
          : specifier === "node:path"
            ? { default: path }
            : specifier === "node:module"
              ? { createRequire: () => ({ resolve: () => "/installed/tauri.js" }) }
              : { appName, appIconPath: path.join(root, "icon with spaces $(echo BAD).png"), repoRoot: root };
    return new vm.SyntheticModule(
      Object.keys(exports),
      function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      },
      { context },
    );
  });
  await module.evaluate();
  assert.equal(calls.length, file.includes("generate-") ? 2 : 1);
  for (const [command, args, options] of calls) {
    assert.equal(command, process.execPath);
    assert.equal(args[0], "/installed/tauri.js");
    assert.ok(!options.shell, "build arguments must never pass through a shell");
    if (file.includes("generate-")) assert.equal(args.at(-1), path.join(root, "icon with spaces $(echo BAD).png"));
    else {
      assert.deepEqual(Array.from(args.slice(1, 4)), ["build", "--bundles", "deb,appimage"]);
      assert.equal(
        JSON.parse(args.at(-1)).productName,
        file.startsWith("desktop-server/") ? `${appName} Server` : appName,
      );
    }
  }
}
console.log("build argument check passed");
