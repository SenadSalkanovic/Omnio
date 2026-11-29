// Fills Set-up/ — the folder a user is actually handed. Nothing in there is
// source: two installers per platform, the one runtime dependency that is not
// inside them, and a text file telling a non-technical person what to click.
//
//   node scripts/package-release.mjs            whatever is already built
//   node scripts/package-release.mjs --build    build it all first, then copy
//   node scripts/package-release.mjs --apk      also cut a new Android release
//   … --apk --version 1.4.0                     that version instead of a bump
//
// Build the bundles per platform beforehand (or pass --build):
//   Linux    cd desktop && npm run build -- --bundles deb,appimage   (both apps)
//   Windows  ./scripts/build-windows.sh
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appName } from "./branding.mjs";
import { createSourceArchive } from "./source-archive.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const setup = path.join(repoRoot, "Set-up");
const WINDOWS_TARGET = "x86_64-pc-windows-msvc";
// Numbered because the server has to exist before a client can be pointed at
// it, and a folder of files sorts alphabetically by default.
const CLIENT = "2 - gallery and folder sync";
const SERVER = "1 - server";

const build = process.argv.includes("--build");
const apk = process.argv.includes("--apk");
// --version applies to the Android app only. The desktop apps carry their own
// number in their tauri.conf.json; Android's is different in kind, because the
// in-app updater compares versionCode to decide an update exists.
const requestedVersion = argumentAfter("--version");
const newestSource = await newestSourceTime();

if (build) {
  run("node", ["scripts/generate-tauri-icons.mjs"]);
  if (process.platform === "linux") run("bash", ["scripts/build-windows.sh"]);
  else if (process.platform !== "win32") throw new Error("Release packaging supports Linux and Windows hosts.");
  for (const app of ["desktop", "desktop-server"]) {
    run(
      "node",
      ["build.mjs", "--bundles", process.platform === "win32" ? "nsis" : "deb,appimage"],
      path.join(repoRoot, app),
    );
  }
}
const android = apk ? await buildApk() : null;

const windows = [
  { app: "desktop-server", label: SERVER, pattern: /\.exe$/ },
  { app: "desktop", label: CLIENT, pattern: /\.exe$/ },
];
const linux = [
  { app: "desktop-server", label: SERVER, pattern: /\.(deb|AppImage)$/ },
  { app: "desktop", label: CLIENT, pattern: /\.(deb|AppImage)$/ },
];

const stale = [];

await fsp.rm(setup, { recursive: true, force: true });
const copiedWindows = await collect("windows", windows, path.join(process.platform === "win32" ? "" : WINDOWS_TARGET, "release", "bundle"));
const copiedLinux = await collect("linux", linux, path.join("release", "bundle"));

// The WebView2 runtime is the one thing the Windows apps need that is not in
// their installer: it is the renderer they draw into. The installer downloads
// it automatically, so this copy is only for a PC with no internet.
if (copiedWindows) {
  const bootstrapper = path.join(setup, "windows", "MicrosoftEdgeWebview2Setup.exe");
  const response = await fetch("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
  if (response.ok) {
    await fsp.writeFile(bootstrapper, Buffer.from(await response.arrayBuffer()));
    console.log("  + MicrosoftEdgeWebview2Setup.exe");
  } else {
    console.warn("  ! could not fetch the WebView2 bootstrapper — skipped");
  }
}

// CRLF for the Windows one only: it is opened in Notepad, and a .txt that
// arrives as one endless line is a bad first impression.
if (copiedWindows) {
  await fsp.writeFile(path.join(setup, "windows", "READ ME FIRST.txt"), windowsReadme().replace(/\n/g, "\r\n"));
}
if (copiedLinux) {
  await fsp.writeFile(path.join(setup, "linux", "READ ME FIRST.txt"), linuxReadme());
  const installer = path.join(setup, "linux", "install.sh");
  await fsp.writeFile(installer, linuxInstaller());
  await fsp.chmod(installer, 0o755);
}
if (android) {
  const destination = path.join(setup, "android");
  await fsp.mkdir(destination, { recursive: true });
  const slug =
    appName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "oblaknest";
  const name = `${slug}-${android.versionName}.apk`;
  await fsp.copyFile(android.apkPath, path.join(destination, name));
  await fsp.writeFile(path.join(destination, "READ ME FIRST.txt"), androidReadme(android, name));
  console.log(`  + android/${name}`);
}
if (!copiedWindows && !copiedLinux && !android) throw new Error("No release artifacts found. Build an installer or use --apk first.");
await fsp.writeFile(path.join(setup, "READ ME FIRST.txt"), rootReadme(copiedWindows, copiedLinux, android));
for (const entry of ["LICENSE", "COPYRIGHT", "THIRD_PARTY_NOTICES.md", "TRADEMARKS.md", "licenses"]) {
  await fsp.cp(path.join(repoRoot, entry), path.join(setup, entry), { recursive: true });
}
await createSourceArchive(path.join(setup, "source.tar.gz"));

console.log(`\nSet-up/ is ready${copiedWindows && copiedLinux ? "" : " (one platform only — see above)"}.`);
if (stale.length) {
  console.warn(
    `\n!! ${stale.length} bundle(s) predate the source and do NOT contain your latest changes:\n` +
      stale.map((entry) => `!!   ${entry}`).join("\n") +
      `\n!! Rebuild those before handing this folder to anyone.`,
  );
}
if (android) {
  console.log(
    `\nAndroid ${android.versionName} (versionCode ${android.versionCode}).` +
      `\nPublish it in Administration → App update with exactly those two values,` +
      `\nor phones already running the app will not see the update.`,
  );
}

// Copies every bundle an app produced into Set-up/<platform>/<label>/, and
// says so plainly when there is nothing to copy: a silently empty release
// folder is the one outcome nobody notices until it is in someone's hands.
async function collect(platform, apps, bundleDir) {
  let copied = false;
  for (const { app, label, pattern } of apps) {
    const root = path.join(repoRoot, app, "src-tauri", "target", bundleDir);
    const files = await walk(root);
    const product = app === "desktop-server" ? `${appName} Server_` : `${appName}_`;
    const matches = files.filter((file) => pattern.test(file) && path.basename(file).startsWith(product));
    if (!matches.length) {
      console.warn(`  ! ${platform}: nothing built for ${app} — skipping`);
      continue;
    }
    const destination = path.join(setup, platform, label);
    await fsp.mkdir(destination, { recursive: true });
    for (const file of matches) {
      await fsp.copyFile(file, path.join(destination, path.basename(file)));
      const age = (await fsp.stat(file)).mtimeMs < newestSource ? "  ← STALE, older than the source" : "";
      console.log(`  + ${platform}/${label}/${path.basename(file)}${age}`);
      if (age) stale.push(`${platform}/${label}/${path.basename(file)}`);
    }
    copied = true;
  }
  return copied;
}

// When was the code last touched. An artifact older than this was built from
// something else, and copying it without a word is how a fixed bug ends up
// shipped unfixed — a build can fail for reasons that leave the previous
// bundle sitting right where this script looks for it.
async function newestSourceTime() {
  const roots = [
    path.join(repoRoot, "server", "src"),
    path.join(repoRoot, "web", "public"),
    path.join(repoRoot, "desktop", "src-tauri", "src"),
    path.join(repoRoot, "desktop-server", "src-tauri", "src"),
  ];
  let newest = 0;
  for (const root of roots) {
    for (const file of await walk(root)) {
      newest = Math.max(newest, (await fsp.stat(file)).mtimeMs);
    }
  }
  return newest;
}

/* ---------- Android ---------- */

// Bumps the version in app/build.gradle.kts, builds a signed release APK, and
// hands back what the admin panel needs to publish it.
async function buildApk() {
  const gradleFile = path.join(repoRoot, "app", "build.gradle.kts");
  const gradle = await fsp.readFile(gradleFile, "utf8");
  const currentName = gradle.match(/versionName = "([^"]+)"/)?.[1];
  const currentCode = Number(gradle.match(/versionCode = (\d+)/)?.[1]);
  if (!currentName || !Number.isInteger(currentCode)) {
    console.error("Could not read versionName/versionCode from app/build.gradle.kts");
    process.exit(1);
  }

  const versionName = requestedVersion || bumpPatch(currentName);
  if (!/^\d+\.\d+\.\d+$/.test(versionName)) {
    console.error(`--version must look like 1.2.3, got "${versionName}"`);
    process.exit(1);
  }
  // Always +1, never derived from the name: this is the only number the phone
  // compares, and it has to rise even if someone re-releases the same name.
  const versionCode = currentCode + 1;

  console.log(`\nAndroid ${currentName} (${currentCode}) → ${versionName} (${versionCode})`);
  await fsp.writeFile(
    gradleFile,
    gradle
      .replace(/versionCode = \d+/, `versionCode = ${versionCode}`)
      .replace(/versionName = "[^"]+"/, `versionName = "${versionName}"`),
  );

  run("node", ["scripts/generate-salko-oblak-icons.mjs"]);
  await ensureKeystore();
  if (process.platform === "win32") run("cmd.exe", ["/d", "/c", "gradlew.bat", ":app:assembleRelease"]);
  else run("./gradlew", [":app:assembleRelease"]);

  const apkPath = path.join(repoRoot, "app", "build", "outputs", "apk", "release", "app-release.apk");
  if (!(await exists(apkPath))) {
    // The unsigned name is what appears when no keystore was picked up, and an
    // unsigned APK cannot be installed at all — better to stop than to ship it.
    console.error(`No signed APK at ${path.relative(repoRoot, apkPath)}. Check the signing config.`);
    process.exit(1);
  }
  return { versionName, versionCode, apkPath };
}

// "1" → "1.0.1", "1.0" → "1.0.1", "1.4.9" → "1.4.10". Missing parts count as
// zero, so a two-part version does not have to be fixed by hand first.
function bumpPatch(version) {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => Number(part) || 0);
  return `${major}.${minor}.${patch + 1}`;
}

// One keystore, created once, kept outside the repo. Android ties an app's
// identity to its signing key: install an update signed with a different one and
// the phone refuses it, with no way back short of uninstalling (which takes the
// app's data with it). So this is generated exactly once and must be backed up.
async function ensureKeystore() {
  const dir = path.join(os.homedir(), ".config", "salko-oblak");
  const properties = path.join(dir, "release.properties");
  if (await exists(properties)) return;

  const store = path.join(dir, "release.jks");
  // base64url: no quoting problems in a .properties file.
  const password = crypto.randomBytes(24).toString("base64url");
  await fsp.mkdir(dir, { recursive: true });
  run("keytool", [
    "-genkeypair",
    "-storetype",
    "PKCS12",
    "-keystore",
    store,
    "-alias",
    "salko-oblak",
    "-keyalg",
    "RSA",
    "-keysize",
    "4096",
    // ~27 years. An expired key cannot sign an update either.
    "-validity",
    "10000",
    "-storepass",
    password,
    "-keypass",
    password,
    "-dname",
    "CN=OblakNest, O=OblakNest, C=SI",
  ]);
  await fsp.writeFile(
    properties,
    `storeFile=${store}\nstorePassword=${password}\nkeyAlias=salko-oblak\nkeyPassword=${password}\n`,
    { mode: 0o600 },
  );
  await fsp.chmod(store, 0o600);
  console.log(
    `\n  !! Created a NEW signing key: ${dir}\n` +
      `  !! Back that folder up somewhere safe, now.\n` +
      `  !! Lose it and no phone with this app installed can ever be updated\n` +
      `  !! again — they would have to uninstall first, losing the app's data.\n`,
  );
}

async function exists(entry) {
  return await fsp.stat(entry).then(
    () => true,
    () => false,
  );
}

function argumentAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? "" : (process.argv[index + 1] || "").trim();
}

async function walk(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const found = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walk(full)));
    else found.push(full);
  }
  return found;
}

function run(command, args, cwd = repoRoot) {
  const { status } = spawnSync(command === "node" ? process.execPath : command, args, { cwd, stdio: "inherit" });
  if (status !== 0) {
    console.error(`${command} ${args.join(" ")} failed`);
    process.exit(status ?? 1);
  }
}

function androidReadme(android, fileName) {
  return `OBLAKNEST - ANDROID
=====================

  ${fileName}   (version ${android.versionName})

INSTALLING IT
-------------
1. Copy the file to the phone - by cable, or send it to yourself.
2. Open it on the phone. Android will say it cannot install apps from this
   source; that is normal for an app that does not come from the Play Store.
   Tap the prompt, allow it for the app you opened it with, and go back.
3. Install.

You only do this once. From then on the app updates itself: when a newer
version is published on the server, the app offers it.

FIRST START
-----------
1. Enter the server address, the same one the computers use.
2. Tap "Ask for approval".
3. On the computer running the server, open Administration and approve the
   phone.
4. Come back and sign in.

Then turn on auto-upload if you want the camera roll to back itself up.

Note: the phone reaches the server over your own network. Using it away from
home needs the server published over HTTPS - ask whoever gave you this.
`;
}

function rootReadme(hasWindows, hasLinux, android) {
  return `OBLAKNEST
===========

Your own photo and video cloud. It runs on your own computer: nothing is
uploaded to anyone else's service, and there is no monthly bill.

There are two programs, and they do different jobs:

  THE SERVER  keeps the photos. It runs on ONE computer - the one that stays
              on, and has the disk space. Everything else talks to it.

  THE GALLERY looks at the photos, and uploads folders automatically. Install
              it on every computer you want to use, including the one running
              the server.

WHICH FOLDER
------------
${[
  hasWindows && "  windows\\    Windows 10 and 11",
  hasLinux && "  linux/      Linux",
  android && "  android/    Android phones and tablets (gallery only)",
]
  .filter(Boolean)
  .join("\n")}

Open the folder for your system and read the "READ ME FIRST" inside it.

IN WHAT ORDER
-------------
Install the server first and start it. It will show you an address that looks
like http://127.0.0.1:4000 - the gallery asks for that address, so keep it.

Every new device has to be approved once, by you, in the server's
Administration window. That is deliberate: it is what stops anyone else
getting in.
`;
}

function windowsReadme() {
  return `OBLAKNEST - WINDOWS
=====================

WHAT TO DO
----------
1. Open "1 - server" and run the file ending in setup.exe.
   Do this on the ONE computer that will keep the photos.

2. Open "2 - gallery and folder sync" and run the file ending in setup.exe.
   Do this on every computer you want to look at photos from.

You can install both on the same computer. That is the normal setup.

Windows will say "Windows protected your PC". That is because these programs
are not signed with a paid certificate, not because anything is wrong with
them. Click "More info", then "Run anyway".

FIRST START - THE SERVER
------------------------
The server window asks for three things:

  1. An administrator username and password. You invent these. They are what
     you will use to approve devices and create accounts. Press Generate for a
     strong password, and write it down somewhere safe.
  2. The folder where the photos and videos should be kept. An external drive
     is fine. Pick somewhere with room.
  3. Press Start.

That is the whole setup. Everything under "Advanced" already works; it is
there for the rare case where another program is using port 4000.

The window shows an address like http://127.0.0.1:4000. The gallery asks for
that address.

Closing the window does not stop the server - it keeps running in the tray, by
the clock. Right-click the tray icon and choose Quit to really stop it.

FIRST START - THE GALLERY
-------------------------
1. Enter the server address from above.
2. Press "Ask for approval".
3. Go to the server, open Administration, and approve the device.
4. Come back and sign in.

Then "Add folder" if you want a folder on this PC to upload itself.

VIDEO SUPPORT
-------------
The server needs FFmpeg to make video poster images and browser-compatible
previews. FFmpeg is a separate project and is not inside this installer.

Open Terminal or PowerShell and run:

  winget install --exact --id Gyan.FFmpeg

Then quit and reopen the server app. If FFmpeg was missing before, the server
will generate the missing video posters after it restarts. Original videos
remain stored even when FFmpeg is unavailable.

IF SOMETHING GOES WRONG
-----------------------
The window is blank / white
  The WebView2 runtime is missing - it is what draws the screen. The installer
  normally fetches it, but it needs internet to do that. If this PC has none,
  run MicrosoftEdgeWebview2Setup.exe in this folder (on a PC that does have
  internet it installs itself, so you will not need it).

"Port 4000 is already in use"
  Another program has it. Open Advanced in the server window and change the
  port, then press Save and restart. Remember to use the new address in the
  gallery.

The gallery says it cannot reach the server
  Check the server is actually running (its window says so), and that the
  address matches exactly, including the http:// and the number after the
  colon.

Reaching it from your phone, or from outside the house, needs an HTTPS proxy
in front of the server. That is a separate setup - ask whoever gave you this.
`;
}

function linuxReadme() {
  return `OBLAKNEST - LINUX
===================

WHAT TO DO
----------
Open a terminal in this folder and run:

    ./install.sh

It installs both programs and the system libraries they need. Answer yes when
it asks for your password - installing software needs it.

To install only one of them:

    ./install.sh server     the one computer that keeps the photos
    ./install.sh gallery    every computer that looks at them

WHAT YOU GET
------------
Two files per program:

  .deb        for Debian, Ubuntu, Mint and anything else apt-based.
              install.sh uses this when your system has apt.

  .AppImage   works anywhere. No installation: mark it executable
              (chmod +x) and run it directly. install.sh uses this
              on everything else, and puts it in ~/.local/bin.

FIRST START
-----------
Start the server first ("OblakNest Server" in your application menu). It
asks for three things:

  1. An administrator username and password - you invent these. Press
     Generate for a strong password and write it down.
  2. The folder where photos and videos are kept. An external drive is fine.
  3. Press Start.

The window then shows an address like http://127.0.0.1:4000.

Now start the gallery ("OblakNest"), enter that address, press "Ask for
approval", approve the device in the server's Administration window, and sign
in.

Closing a window leaves the program in the tray. Quit from the tray icon stops
it for real.

VIDEO SUPPORT
-------------
install.sh installs FFmpeg through your Linux package manager. It remains a
separate program under its own license; it is not contained in these app files.
Without FFmpeg, original videos are still stored, but poster images and
browser-compatible previews are unavailable until FFmpeg is installed and the
server is restarted.

IF SOMETHING GOES WRONG
-----------------------
Nothing happens when you start it
  Run it from a terminal so you can see the error. The usual cause is a
  missing webkit2gtk - install.sh installs it, so run that first.

No icon appears in the tray
  Some desktops (GNOME) need an extension for tray icons. The program still
  works; use the application menu to open its window again.

"Port 4000 is already in use"
  Open Advanced in the server window, change the port, Save and restart, and
  use the new address in the gallery.
`;
}

function linuxInstaller() {
  return `#!/usr/bin/env bash
# Installs OblakNest. Uses the .deb where apt exists, the AppImage otherwise.
#
#   ./install.sh            both programs
#   ./install.sh server     just the server
#   ./install.sh gallery    just the gallery
set -euo pipefail
cd "$(dirname "$0")"

what="\${1:-both}"
[ "$what" = "both" ] || [ "$what" = "server" ] || [ "$what" = "gallery" ] || {
  echo "Usage: ./install.sh [both|server|gallery]" >&2
  exit 1
}

say() { printf '\\n\\033[1m==> %s\\033[0m\\n' "$1"; }

# FFmpeg, the webview and the tray icon are external system dependencies.
say "System dependencies"
if command -v apt-get >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y ffmpeg libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1
elif command -v pacman >/dev/null; then
  sudo pacman -S --needed ffmpeg webkit2gtk-4.1 gtk3 libappindicator-gtk3
elif command -v dnf >/dev/null; then
  sudo dnf install -y ffmpeg webkit2gtk4.1 gtk3 libappindicator-gtk3
else
  echo "Unknown system - install FFmpeg, webkit2gtk 4.1, gtk3 and libappindicator yourself."
fi

install_one() {
  local folder="$1" name="$2"
  local deb appimage
  # Absolute, because apt only treats an argument as a file when it looks like
  # a path, and because the name has spaces in it.
  deb=$(find "$PWD/$folder" -maxdepth 1 -name '*.deb' | head -1)
  appimage=$(find "$PWD/$folder" -maxdepth 1 -name '*.AppImage' | head -1)

  say "$name"
  if command -v apt-get >/dev/null && [ -n "$deb" ]; then
    sudo apt-get install -y "$deb"
    echo "installed - find it in your application menu"
  elif [ -n "$appimage" ]; then
    mkdir -p "$HOME/.local/bin"
    install -m 755 "$appimage" "$HOME/.local/bin/$(basename "$appimage")"
    echo "installed to ~/.local/bin/$(basename "$appimage")"
    case ":$PATH:" in
      *":$HOME/.local/bin:"*) ;;
      *) echo "NOTE: ~/.local/bin is not in your PATH - run it by full path, or add it." ;;
    esac
  else
    echo "Nothing to install in $folder" >&2
    return 1
  fi
}

case "$what" in
  both)    install_one "${SERVER}" "Server"; install_one "${CLIENT}" "Gallery and folder sync" ;;
  server)  install_one "${SERVER}" "Server" ;;
  gallery) install_one "${CLIENT}" "Gallery and folder sync" ;;
esac

say "Done"
echo "Start the server first, then the gallery. See READ ME FIRST.txt."
`;
}
