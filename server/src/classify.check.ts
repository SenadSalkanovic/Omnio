// Self-check for the triplicated media classification: npm run check:classify
// Fails if the server, the web app and the desktop client stop agreeing on
// which extensions are photos and which are videos.
//
// The three copies are deliberate — three languages, and a codegen step would
// cost more than it saves (see the header comment in classify.rs). This check
// is the alarm that makes the duplication safe to keep.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./config.js";

type Copy = {
  label: string;
  file: string;
  source: string;
  // The text that ends with the '[' opening the list, per language.
  rawOpener: string;
  videoOpener: string;
  // How the classify function reads each list, in source order.
  videoUse: string;
  rawUse: string;
};

function load(label: string, relative: string, openers: Omit<Copy, "label" | "file" | "source">): Copy {
  const file = path.join(projectRoot, relative);
  return { label, file, source: fs.readFileSync(file, "utf8"), ...openers };
}

const copies = [
  load("server", "server/src/mediaIngest.ts", {
    rawOpener: "const rawImageExtensions = new Set([",
    videoOpener: "const videoExtensions = new Set([",
    videoUse: "videoExtensions.has(",
    rawUse: "rawImageExtensions.has(",
  }),
  load("web", "web/public/js/gallery.js", {
    rawOpener: "const rawImageExtensions = new Set([",
    videoOpener: "const videoExtensions = new Set([",
    videoUse: "videoExtensions.has(",
    rawUse: "rawImageExtensions.has(",
  }),
  load("desktop", "desktop/src-tauri/src/classify.rs", {
    // `const RAW_IMAGE_EXTENSIONS: &[&str] = &[` — the opener has to run all the
    // way to the initializer, or the '[' of the &[&str] type annotation wins and
    // the parse yields nothing.
    rawOpener: "const RAW_IMAGE_EXTENSIONS: &[&str] = &[",
    videoOpener: "const VIDEO_EXTENSIONS: &[&str] = &[",
    videoUse: "VIDEO_EXTENSIONS.contains(",
    rawUse: "RAW_IMAGE_EXTENSIONS.contains(",
  }),
];

// Bracket-matches the list that `opener` opens and returns the quoted entries.
function extensions(copy: Copy, opener: string) {
  const at = copy.source.indexOf(opener);
  assert.notEqual(at, -1, `${copy.label}: no declaration matching \`${opener}\` — it was renamed or reformatted`);
  const start = at + opener.length - 1;
  let depth = 0;
  let end = -1;
  for (let i = start; i < copy.source.length; i += 1) {
    if (copy.source[i] === "[") depth += 1;
    else if (copy.source[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.notEqual(end, -1, `${copy.label}: the list opened by \`${opener}\` is never closed`);
  const found = (copy.source.slice(start, end).match(/"[a-z0-9]+"/g) || []).map((entry) => entry.slice(1, -1));
  // The assert that keeps this check honest: a parser that quietly returns
  // nothing makes every comparison below trivially true, and the guard rots
  // into a no-op that reports "passed" forever.
  assert.ok(
    found.length > 0,
    `${copy.label}: parsed 0 extensions from \`${opener}\` — the parser is broken, not the lists`,
  );
  return found.sort();
}

for (const [listName, opener] of [
  ["raw image", "rawOpener"],
  ["video", "videoOpener"],
] as const) {
  const [first, ...rest] = copies.map((copy) => ({ label: copy.label, list: extensions(copy, copy[opener]) }));
  for (const other of rest) {
    assert.deepEqual(
      other.list,
      first.list,
      `${listName} extensions drifted: ${other.label} does not match ${first.label}. ` +
        `Change all three (server/src/mediaIngest.ts, web/public/js/gallery.js, desktop/src-tauri/src/classify.rs).`,
    );
  }
}

// Video is tested first everywhere, so a file matching both lists lands on
// video. Swapping the two branches in one copy would send .mp4 to the photo
// grid on that client only.
for (const copy of copies) {
  const video = copy.source.indexOf(copy.videoUse);
  const raw = copy.source.indexOf(copy.rawUse);
  assert.notEqual(video, -1, `${copy.label}: no use of \`${copy.videoUse}\``);
  assert.notEqual(raw, -1, `${copy.label}: no use of \`${copy.rawUse}\``);
  assert.ok(video < raw, `${copy.label}: video must be classified before image, or .mp4 files land in the photo grid`);
}

console.log("classification check passed");
