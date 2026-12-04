import assert from "node:assert/strict";

class FakeClassList {
  values = new Set();

  add(...names) {
    names.forEach((name) => this.values.add(name));
  }

  remove(...names) {
    names.forEach((name) => this.values.delete(name));
  }

  contains(name) {
    return this.values.has(name);
  }

  toggle(name, force) {
    const add = force ?? !this.values.has(name);
    add ? this.values.add(name) : this.values.delete(name);
    return add;
  }
}

class FakeElement {
  classList = new FakeClassList();
  dataset = {};
  children = [];
  listeners = new Map();
  style = { setProperty() {} };
  value = "";
  files = [];
  src = "";
  open = true;
  readyState = 0;

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type) {
    const results = [...(this.listeners.get(type) || [])].map((listener) => listener({ type, preventDefault() {} }));
    return results[0];
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  selectors = new Map();

  querySelector(selector) {
    if (!this.selectors.has(selector)) this.selectors.set(selector, new FakeElement());
    return this.selectors.get(selector);
  }

  click() { return this.dispatch("click"); }
  remove() {}

  querySelectorAll() {
    return [];
  }

  setAttribute(name, value) {
    this[name] = String(value);
  }

  removeAttribute(name) {
    this[name] = "";
  }

  scrollIntoView() {}
  getBoundingClientRect() {
    return { width: 54, height: 64, top: 0, bottom: 64, left: 0, right: 54 };
  }
  pause() {}
  // A real media element queues `emptied` as a task rather than firing it
  // inline, so it arrives after the awaits that follow — the ordering that
  // once made every video report itself unplayable.
  load() {
    setTimeout(() => this.dispatch("emptied"), 0);
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
}

const elements = new Map();
const element = (selector) => {
  if (!elements.has(selector)) elements.set(selector, new FakeElement());
  return elements.get(selector);
};

globalThis.document = {
  addEventListener() {},
  body: new FakeElement(),
  documentElement: new FakeElement(),
  querySelector: element,
  querySelectorAll: () => [],
  createElement: () => new FakeElement(),
};
globalThis.window = {
  addEventListener() {},
  innerWidth: 1920,
  innerHeight: 1080,
  scrollY: 0,
};
globalThis.location = { origin: "http://127.0.0.1:4000" };
const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
Object.defineProperty(globalThis, "crypto", {
  value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
  configurable: true,
});
Object.defineProperty(globalThis, "navigator", {
  value: { language: "en", platform: "test", userAgent: "test" },
  configurable: true,
});
globalThis.screen = { width: 1920, height: 1080 };
globalThis.IntersectionObserver = class {
  observe() {}
  unobserve() {}
};
globalThis.ResizeObserver = class {
  observe() {}
};
globalThis.requestAnimationFrame = (callback) => callback();
globalThis.confirm = () => true;
globalThis.alert = () => {};
globalThis.prompt = () => null;

const decoders = new Map();
globalThis.Image = class {
  set src(value) {
    this.url = value;
  }

  decode() {
    return new Promise((resolve, reject) => {
      if (!decoders.has(this.url)) decoders.set(this.url, []);
      decoders.get(this.url).push({ resolve, reject });
    });
  }
};

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const finishDecode = (url, error) => {
  const decoder = decoders.get(url)?.shift();
  assert.ok(decoder, `missing decoder for ${url}`);
  error ? decoder.reject(error) : decoder.resolve();
};

const { state } = await import("../public/js/core.js");
assert.match(state.deviceId, /^[0-9a-f]{32}$/);
assert.equal(storage.get("galleryDeviceId"), state.deviceId);
const { openViewer } = await import("../public/js/viewer.js");
const { subtitleFileAsVtt } = await import("../public/js/video-subtitles.js");
assert.equal(
  subtitleFileAsVtt("translation.SRT", "\uFEFF1\r\n00:00:00,250 --> 00:00:02,750\r\nŽivjo, svet!\r\n"),
  "WEBVTT\n\n00:00:00.250 --> 00:00:02.750\nŽivjo, svet!\n",
);
assert.throws(() => subtitleFileAsVtt("bad.vtt", "<html>"));

const viewerImage = element("#viewerImage");
const viewerVideo = element("#viewerVideo");
const viewerStrip = element("#viewerStrip");
const prevButton = element("#prevButton");
const nextButton = element("#nextButton");
const items = [
  { id: "a", originalName: "a.jpg", mediaType: "image", thumbUrl: "/a-thumb", fileUrl: "/a-full" },
  { id: "b", originalName: "b.jpg", mediaType: "image", thumbUrl: "/b-thumb", fileUrl: "/b-full" },
  { id: "c", originalName: "c.jpg", mediaType: "image", thumbUrl: "/c-thumb", fileUrl: "/c-full" },
];
const brokenThumbItem = {
  id: "d",
  originalName: "d.jpg",
  mediaType: "image",
  thumbUrl: "/d-thumb",
  fileUrl: "/d-full",
};
const videoItem = {
  id: "e",
  originalName: "e.mp4",
  mediaType: "video",
  fileUrl: "/e-full",
};

state.deviceStatus = "approved";
state.selectedType = "photo";
state.selected = items[0];
state.visible = items;
viewerImage.src = "/a-full";
viewerImage.classList.remove("hidden");

const firstStep = nextButton.dispatch("click");
assert.equal(state.selected.id, "b", "the first click must select the next image");
nextButton.dispatch("click");
assert.equal(state.selected.id, "b", "a second synchronous click must be ignored while the first preview loads");
await settle();

assert.equal(state.selected.id, "b", "rapid clicks must not start a second navigation while the first preview loads");
assert.equal(viewerImage.src, "/a-full", "the current image must stay visible until the next preview decodes");

finishDecode("http://127.0.0.1:4000/b-thumb");
await firstStep;
assert.equal(
  viewerImage.src,
  "http://127.0.0.1:4000/b-thumb",
  "the decoded next preview must replace the current image",
);

const oldStep = nextButton.dispatch("click");
assert.equal(state.selected.id, "c", "the next step must start normally");
await settle();
const directJump = viewerStrip.children.find((thumb) => thumb.dataset.id === "a").dispatch("click");
assert.equal(state.selected.id, "a", "a strip click must supersede the in-flight step");
const replacementStep = nextButton.dispatch("click");
assert.equal(state.selected.id, "b", "the superseded step must not keep the arrow locked");
await settle();
finishDecode("http://127.0.0.1:4000/b-thumb");
await replacementStep;
assert.equal(viewerImage.src, "http://127.0.0.1:4000/b-thumb", "only the newest navigation may paint");

const failedThumbNavigation = openViewer(brokenThumbItem);
await settle();
finishDecode("http://127.0.0.1:4000/d-thumb", new Error("broken thumbnail"));
await settle();
assert.equal(viewerImage.src, "http://127.0.0.1:4000/b-thumb", "a failed decode must keep the safe old image");
finishDecode("http://127.0.0.1:4000/d-full");
await failedThumbNavigation;
assert.equal(viewerImage.src, "http://127.0.0.1:4000/d-full", "the decoded full image must replace it later");

let videoReady = false;
let videoPlayable = null;
const videoNavigation = openViewer(videoItem).then((ok) => {
  videoReady = true;
  videoPlayable = ok;
});
await settle();
assert.equal(videoReady, false, "video navigation must wait for a usable frame");
// Lets the queued `emptied` from the previous item's teardown land.
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(videoReady, false, "the previous item's teardown event must not be read as a failed video");
assert.equal(viewerVideo.classList.contains("hidden"), false, "the video surface must stay visible");
viewerVideo.readyState = 2;
viewerVideo.dispatch("loadeddata");
await videoNavigation;
assert.equal(videoReady, true, "loaded video data must release the navigation lock");
assert.equal(videoPlayable, true, "a video that reached a decoded frame must not fall back to 'no preview'");

void oldStep;
void directJump;

console.log("viewer navigation check passed");

// Drive downloads on the server origin must hand the URL to the browser without reading file bytes.
const { renderDrive, loadDrive, uploadDriveFiles, downloadDriveItem } = await import("../public/js/drive.js");
const driveList = element("#driveList");
const hugeFile = { id: "huge", originalName: "huge.bin", sizeBytes: 8 * 1024 ** 3, fileUrl: "/api/drive/huge/file" };
state.apiBase = location.origin;
state.driveItems = [hugeFile];
state.drivePath = [];
state.driveParentId = null;
globalThis.fetch = () => { throw new Error("same-origin download must not fetch into JavaScript memory"); };
renderDrive();
await downloadDriveItem(hugeFile);
assert.equal(document.body.children.at(-1).href, location.origin + hugeFile.fileUrl);
assert.equal(document.body.children.at(-1).download, hugeFile.originalName);

for (const networkFailure of [false, true]) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push([url, options.method || "GET"]);
    if (url.endsWith("/chunk")) {
      if (networkFailure) throw new Error("offline");
      return Response.json({ error: "upload rejected" }, { status: 500 });
    }
    if (options.method === "POST") return Response.json({ uploadId: "failed", chunkSize: 4 });
    if (options.method === "DELETE") return Response.json({ ok: true });
    if (url.endsWith("/uploads")) return Response.json({ uploads: [] });
    return Response.json({ items: [], path: [] });
  };
  const file = new Blob(["AAAABBBB"]);
  file.name = "sample.bin";
  await uploadDriveFiles([file]);
  assert.ok(calls.some(([url, method]) => url.endsWith("/uploads/failed") && method === "DELETE"), "failed transfers must release their session");
}
let cancelled = false;
globalThis.fetch = async (url, options = {}) => {
  if (options.method === "DELETE") { cancelled = true; return Response.json({ ok: true }); }
  if (url.endsWith("/uploads")) return Response.json({ uploads: cancelled ? [] : [{ id: "orphan", originalName: "pending.bin", uploadedBytes: 4, sizeBytes: 8 }] });
  return Response.json({ items: [], path: [] });
};
await loadDrive();
const cancel = driveList.children.at(-1).children.at(-1);
assert.equal(cancel.textContent, "Cancel");
await cancel.click();
assert.equal(cancelled, true, "sessions left by an offline client must remain cancellable after loading Drive");
console.log("Drive download and upload lifecycle check passed");
