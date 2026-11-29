// Photo/video gallery: media list, date-grouped grid, uploads (incl. drag & drop).
import { t } from "../i18n.js";
import {
  state,
  MEDIA_VIEWS,
  api,
  authHeaders,
  lazyImage,
  cancelLazyImage,
  resetLazyImages,
  loadVisibleThumbs,
  clearObjectUrls,
  dateLabel,
  groupByDate,
} from "./core.js";
import { grid, gridEmpty, search, uploadButton, uploadInput, dropZone } from "./dom.js";
import { setUploadStatus, holdUploadStatus, showGallery, updateStorage } from "./shell.js";
import { uploadDriveFiles, driveIconSvgs } from "./drive.js";
import { wireTileSelection } from "./selection.js";
import { refreshPersonCard } from "./people.js";
import { openViewer } from "./viewer.js";
import { buildTimeline } from "./timeline.js";

// Mirrors the server's classification: browsers report RAW/HEIC with an empty
// MIME type, so extension is the fallback signal.
const rawImageExtensions = new Set([
  "dng",
  "cr2",
  "cr3",
  "nef",
  "nrw",
  "arw",
  "srf",
  "sr2",
  "orf",
  "rw2",
  "raf",
  "pef",
  "srw",
  "raw",
  "heic",
  "heif",
  "avif",
  "tif",
  "tiff",
  "bmp",
  "jxl",
]);
const videoExtensions = new Set([
  "mp4",
  "mov",
  "m4v",
  "mkv",
  "webm",
  "avi",
  "3gp",
  "3g2",
  "wmv",
  "mts",
  "m2ts",
  "ts",
  "mpg",
  "mpeg",
  "flv",
]);

function mediaKind(file) {
  const name = String(file.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (file.type.startsWith("video/") || videoExtensions.has(ext)) return "video";
  if (file.type.startsWith("image/") || rawImageExtensions.has(ext)) return "photo";
  return null;
}

// The photos view lays out every day the server knows about before it holds a
// single item of them, and fetches a day's tiles only once that day comes near
// the viewport. That is what lets the year scrubber reach 2016 on the first
// paint — the page is already its full height — and what makes jumping there
// one request instead of forty.
//
// Filtered views (favorites, videos) and search still walk pages of the loaded
// list, unchanged.
// ponytail: search/favorites filter only what's loaded so far — fine until a
// library outgrows a few pages; server-side search is the upgrade path.
const MEDIA_PAGE_SIZE = 500;
// The in-flight page request, so the viewer can await the same load the scroll
// handler already started instead of returning early and dead-ending.
let loadingMore = null;

// No timeline means no skeleton to lay out — an older server, or a library with
// nothing in it yet. Every path below (render, page, flatten) then falls back to
// the plain paging list, which is the point: gating it here keeps the five
// callers from each needing their own empty-days branch.
function skeletonMode() {
  return state.view === "photos" && state.days.length > 0 && !search.value.trim();
}

// Days are UTC, exactly as the server buckets them (server/src/repositories.ts),
// or a photo taken near midnight would be counted under one day and rendered
// under another — and its section would then never look full.
function dayKey(item) {
  return (item.takenAt || item.uploadedAt || "").slice(0, 10);
}

export async function loadMedia() {
  const [timeline, page] = await Promise.all([
    // No timeline (an older server) just means no skeleton: the paging path
    // below still fills the grid.
    api("/api/media/timeline").catch(() => ({ days: [] })),
    api(`/api/media?limit=${MEDIA_PAGE_SIZE}`),
  ]);
  state.days = timeline.days || [];
  state.dayItems = new Map();
  state.items = page.items || [];
  state.mediaCursor = page.nextCursor || null;
  bucketItems(state.items);
  updateStorage(page.usage);
  showGallery();
  renderGrid();
  maybeLoadMore();
  refreshPersonCard();
}

// True while the gallery has items it has not fetched yet — the viewer asks
// before it offers a "next" arrow at the end of what is loaded.
export function hasMoreMedia() {
  return skeletonMode() ? !!nextUnfilledDay() : !!state.mediaCursor;
}

export function loadMoreMedia() {
  if (!state.token) return Promise.resolve();
  if (skeletonMode()) {
    const next = nextUnfilledDay();
    return next ? fillDay(next.day) : Promise.resolve();
  }
  if (!state.mediaCursor) return Promise.resolve();
  if (loadingMore) return loadingMore;
  loadingMore = (async () => {
    const response = await api(`/api/media?limit=${MEDIA_PAGE_SIZE}&before=${encodeURIComponent(state.mediaCursor)}`);
    state.items = state.items.concat(response.items || []);
    state.mediaCursor = response.nextCursor || null;
    // ponytail: full grid re-render per page — fine for a few thousand tiles,
    // virtualize if it ever stutters.
    renderGrid();
    maybeLoadMore();
  })()
    // A failed page must not wedge paging or the viewer that awaits it.
    .catch(() => undefined)
    .finally(() => {
      loadingMore = null;
    });
  return loadingMore;
}

// The first day, at or older than where the viewer is standing, that is still
// short of the count the server promised for it. Anchored on the open photo,
// not on the end of the list: stepping out of a filled June must fetch the rest
// of June, not the oldest gap in the library.
function nextUnfilledDay() {
  const anchor = state.selected || state.visible[state.visible.length - 1];
  const from = anchor ? dayKey(anchor) : "9999-99-99";
  return state.days.find(({ day, count }) => day <= from && loadedForDay(day) < count);
}

function loadedForDay(day) {
  return state.dayItems.get(day)?.length || 0;
}

function maybeLoadMore() {
  // In skeleton mode the day sections ask for themselves as they approach.
  if (!MEDIA_VIEWS.has(state.view) || skeletonMode()) return;
  const remaining = document.documentElement.scrollHeight - window.scrollY - window.innerHeight;
  if (remaining < 1200) loadMoreMedia();
}

/* ---------- day sections: fill on approach, recycle when far ---------- */

const daySections = new Map();
// day key -> the fill request in flight for it.
const filling = new Map();
// Roughly a screen of lead time to fetch, and four to hand the tiles back.
const fillObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) if (entry.isIntersecting) fillDay(entry.target.dataset.day);
  },
  { rootMargin: "800px" },
);
// ponytail: whole sections recycle at 3000px, which is enough for 20k photos on
// a phone; per-tile virtualization is the next rung if it ever stutters.
const keepObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) if (!entry.isIntersecting) recycleDay(entry.target);
  },
  { rootMargin: "3000px" },
);

let metrics = null;

// How much room a day's tiles need before they exist, read from the live CSS:
// the tile size and the column count both change with the viewport, and a wrong
// guess here is a scroll position that jumps the moment the day fills.
function tileMetrics() {
  const probe = document.createElement("div");
  probe.className = "tiles";
  grid.append(probe);
  const style = getComputedStyle(probe);
  const found = {
    columns: style.gridTemplateColumns.split(" ").filter((track) => track.endsWith("px")).length,
    row: parseFloat(style.gridAutoRows) || 0,
    gap: parseFloat(style.rowGap) || 0,
  };
  probe.remove();
  // A grid with no layout yet reports the specified value ("repeat(auto-fill,
  // …)") instead of resolved tracks — there is nothing to measure from.
  return found.columns && found.row ? found : null;
}

function reservedHeight(count) {
  const rows = Math.ceil(count / metrics.columns);
  return rows * metrics.row + Math.max(rows - 1, 0) * metrics.gap;
}

function reserve(tiles, count) {
  tiles.style.height = metrics ? `${reservedHeight(count)}px` : "";
}

function paintDay(day) {
  const section = daySections.get(day);
  if (!section) return;
  const tiles = section.querySelector(".tiles");
  const items = state.dayItems.get(day) || [];
  if (items.length < Number(section.dataset.count)) {
    reserve(tiles, Number(section.dataset.count));
    return;
  }
  tiles.replaceChildren(...items.map(buildTile));
  // The tiles carry their own height now; a leftover reservation would fight it.
  tiles.style.height = "";
}

// Hands a far-away day's tiles back to the browser. The items stay in
// state.dayItems, so scrolling back repaints them without a request.
function recycleDay(section) {
  const tiles = section.querySelector(".tiles");
  if (!tiles.firstChild) return;
  const height = tiles.getBoundingClientRect().height;
  for (const image of tiles.querySelectorAll("img")) cancelLazyImage(image);
  tiles.replaceChildren();
  tiles.style.height = `${height}px`;
}

function fillDay(day) {
  const section = daySections.get(day);
  if (!section) return Promise.resolve();
  const count = Number(section.dataset.count);
  if (loadedForDay(day) >= count) {
    // Already fetched, only recycled: repaint straight from memory.
    paintDay(day);
    return Promise.resolve();
  }
  // Hand back the request already in flight rather than starting a second one:
  // the viewer awaits this to know whether stepping on has anywhere to go.
  const running = filling.get(day);
  if (running) return running;
  const request = (async () => {
    // A day of its own can outgrow a page (a wedding, a holiday dump), so keep
    // asking while the answers keep adding items.
    while (loadedForDay(day) < Number(section.dataset.count)) {
      const before = loadedForDay(day);
      // One page covers this day and runs on into older ones, so scrolling down
      // through a thin year costs one request, not one per day.
      const response = await api(`/api/media?limit=${MEDIA_PAGE_SIZE}&before=${encodeURIComponent(dayCursor(day))}`);
      for (const filled of bucketItems(response.items || [])) paintDay(filled);
      loadVisibleThumbs();
      buildTimeline();
      if (loadedForDay(day) === before) {
        settleDay(day, before);
        break;
      }
    }
  })()
    // Leave the day reserved but empty; approaching it again retries.
    .catch(() => undefined)
    .finally(() => filling.delete(day));
  filling.set(day, request);
  return request;
}

// A day that answered with everything it has and still came up short of the
// count: a photo was deleted elsewhere since the timeline snapshot. Believe the
// items over the count, or the section stays a hole nothing ever fills. A failed
// request does not come through here — that day keeps its count and retries.
function settleDay(day, loaded) {
  const known = state.days.find((entry) => entry.day === day);
  if (known) known.count = loaded;
  daySections.get(day)?.setAttribute("data-count", loaded);
  paintDay(day);
}

// Where to fetch a day from: after the oldest item it already holds, or else
// from the midnight that ends it. The empty id after "~" is what makes that
// midnight exclusive — see server/src/timeline.check.ts.
function dayCursor(day) {
  const loaded = state.dayItems.get(day) || [];
  const anchor = loaded[loaded.length - 1];
  if (anchor) return `${anchor.takenAt || anchor.uploadedAt}~${anchor.id}`;
  const midnight = new Date(`${day}T00:00:00.000Z`);
  midnight.setUTCDate(midnight.getUTCDate() + 1);
  return `${midnight.toISOString()}~`;
}

const byNewestFirst = (a, b) => {
  const at = (item) => item.takenAt || item.uploadedAt || "";
  return at(b).localeCompare(at(a)) || b.id.localeCompare(a.id);
};

// Files items into their days and returns the days that changed. Pages overlap
// (a refetch after an upload, two sections asking at once), so an item that is
// already there must not land twice.
function bucketItems(items) {
  const touched = new Set();
  for (const item of items) {
    const day = dayKey(item);
    const known = state.dayItems.get(day) || [];
    if (known.some((existing) => existing.id === item.id)) continue;
    known.push(item);
    state.dayItems.set(day, known);
    touched.add(day);
  }
  for (const day of touched) state.dayItems.get(day).sort(byNewestFirst);
  if (skeletonMode()) flattenLoaded();
  return touched;
}

// What the rest of the app reads: the local search filter, the viewer's
// prev/next, the person card. Everything fetched so far, in the order the grid
// shows it.
function flattenLoaded() {
  state.items = state.days.flatMap(({ day }) => state.dayItems.get(day) || []);
  state.visible = state.items;
}

window.addEventListener(
  "scroll",
  () => {
    loadVisibleThumbs();
    maybeLoadMore();
  },
  { passive: true },
);

/* ---------- search ----------
 * Typing filters the loaded pages by filename immediately, and a moment later
 * the server answers with what the photos actually contain — a cat, a beach, a
 * screenshot, a person by name. The local pass is not a fallback for slowness:
 * it is also the whole search on a server with no models installed.
 */

const SEARCH_DEBOUNCE_MS = 250;
let searchTimer = null;
// Responses can land out of order; only the newest request may write results.
let latestSearch = 0;

export function scheduleSearch() {
  clearTimeout(searchTimer);
  // Drop stale results now so the grid never shows the previous query's hits
  // under the new text — the local filter covers the gap.
  state.searchResults = null;
  renderGrid();
  if (!search.value.trim()) return;
  searchTimer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
}

async function runSearch() {
  const term = search.value.trim();
  if (!term) return;
  const request = (latestSearch += 1);
  let items = [];
  try {
    const response = await api(`/api/media/search?q=${encodeURIComponent(term)}`);
    items = response.items || [];
  } catch {
    // Leave the local filename filter in place rather than blanking the grid.
    return;
  }
  if (request !== latestSearch) return;
  state.searchResults = items;
  renderGrid();
}

function buildTile(item) {
  const tile = document.createElement("button");
  tile.className = "tile";
  tile.title = item.originalName;
  if (item.thumbUrl) {
    const img = document.createElement("img");
    img.alt = item.originalName;
    tile.append(img);
    lazyImage(img, item.thumbUrl);
  } else {
    tile.classList.add("noThumb");
    tile.innerHTML = item.mediaType === "video" ? driveIconSvgs.video : driveIconSvgs.image;
  }
  if (item.mediaType === "video") {
    const badge = document.createElement("span");
    badge.className = "tileBadge";
    badge.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="m9 6.5 9 5.5-9 5.5Z"/></svg>`;
    tile.append(badge);
  }
  if (item.favorite && item.mediaType !== "video") {
    const favorite = document.createElement("span");
    favorite.className = "tileFavorite";
    favorite.setAttribute("aria-hidden", "true");
    favorite.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m12 21-8-8C-2 6 7-1 12 6c5-7 14 0 8 7Z"/></svg>';
    tile.append(favorite);
  }
  wireTileSelection(tile, item.id, () => openViewer(item));
  return tile;
}

function daySection(day, count, label) {
  const section = document.createElement("section");
  section.className = "day";
  section.dataset.day = day;
  section.dataset.count = count;
  // Noon UTC: whichever way the reader's timezone leans, the year the scrubber
  // reads back off this is the year of the day it labels.
  section.dataset.ts = `${day}T12:00:00Z`;
  const heading = document.createElement("h2");
  heading.textContent = label;
  const tiles = document.createElement("div");
  tiles.className = "tiles";
  section.append(heading, tiles);
  return section;
}

// Every day in the library, at its full height, whether or not its items are
// here yet.
function renderSkeleton() {
  metrics = tileMetrics();
  const fragment = document.createDocumentFragment();
  for (const { day, count } of state.days) {
    const section = daySection(day, count, dateLabel(`${day}T12:00:00Z`));
    fragment.append(section);
    daySections.set(day, section);
  }
  grid.replaceChildren(fragment);
  for (const section of daySections.values()) {
    // Cached days stay virtual too; fillObserver paints only nearby photos.
    reserve(section.querySelector(".tiles"), Number(section.dataset.count));
    fillObserver.observe(section);
    keepObserver.observe(section);
  }
  // Rendered into a grid that had no layout to measure: the sections are up now,
  // so the next frame can size them.
  if (!metrics) requestAnimationFrame(reserveAll);
  // A fill that landed while another view was up filed its items but left
  // state.items alone; this is where they come back.
  flattenLoaded();
  return state.days.length;
}

// Re-reserves every day that has no tiles of its own to stand on — after a
// resize changed the column count, or once a hidden grid finally has layout.
function reserveAll() {
  if (!daySections.size) return;
  metrics = tileMetrics();
  if (!metrics) return;
  for (const section of daySections.values()) {
    const tiles = section.querySelector(".tiles");
    if (!tiles.firstChild) reserve(tiles, Number(section.dataset.count));
  }
}

// Favorites, videos and search: whatever is loaded, filtered and grouped.
function renderFiltered() {
  const term = search.value.trim().toLowerCase();
  // Server results are already filtered by the query; the loaded pages are not.
  const source = term && state.searchResults ? state.searchResults : state.items;
  const items = source.filter((item) => {
    const matchesTerm = state.searchResults ? true : item.originalName.toLowerCase().includes(term);
    const matchesView =
      state.view === "favorites" ? item.favorite : state.view === "videos" ? item.mediaType === "video" : true;
    return matchesTerm && matchesView;
  });
  state.visible = items;
  const fragment = document.createDocumentFragment();
  for (const [label, groupItems] of groupByDate(items)) {
    const section = daySection(dayKey(groupItems[0]), groupItems.length, label);
    section.querySelector(".tiles").append(...groupItems.map(buildTile));
    fragment.append(section);
  }
  grid.replaceChildren(fragment);
  return items.length;
}

export function renderGrid() {
  clearObjectUrls();
  resetLazyImages();
  // Whatever is in the grid now is about to be replaced: stop watching it, or
  // the observers keep firing at sections that are no longer on the page.
  fillObserver.disconnect();
  keepObserver.disconnect();
  daySections.clear();
  const shown = skeletonMode() ? renderSkeleton() : renderFiltered();
  loadVisibleThumbs();
  gridEmpty.classList.toggle("hidden", shown > 0);
  gridEmpty.textContent =
    state.view === "favorites" ? t("no_favorites") : state.view === "videos" ? t("no_videos") : t("no_photos");
  buildTimeline();
}

// A column count that changed under the sections invalidates every reservation.
window.addEventListener("resize", reserveAll);

/* ---------- uploads ---------- */

function uploadWithProgress(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${state.apiBase}${path}`);
    for (const [name, value] of Object.entries(authHeaders())) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => resolve(xhr);
    xhr.onerror = () => reject(new Error(t("upload_failed")));
    xhr.send(form);
  });
}

async function uploadFiles(files) {
  if (!files.length) return;
  const mediaFiles = files.filter((file) => mediaKind(file));
  const driveFiles = files.filter((file) => !mediaKind(file));
  holdUploadStatus();
  const total = mediaFiles.length;
  if (total) setUploadStatus(t("uploading", { done: 0, total }), 0);
  for (const [index, file] of mediaFiles.entries()) {
    const form = new FormData();
    if (file.lastModified) form.append("takenAt", new Date(file.lastModified).toISOString());
    form.append("file", file);
    let xhr;
    try {
      xhr = await uploadWithProgress("/api/media", form, (fraction) => {
        setUploadStatus(
          t("uploading_pct", { done: index + 1, total, pct: Math.round(fraction * 100) }),
          (index + fraction) / total,
        );
      });
    } catch (error) {
      setUploadStatus(error.message);
      return;
    }
    if (xhr.status < 200 || xhr.status >= 300) {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      setUploadStatus(body.error || t("upload_failed"));
      return;
    }
    setUploadStatus(t("uploading", { done: index + 1, total }), (index + 1) / total);
  }
  if (total) {
    await loadMedia();
    setUploadStatus("");
  }
  if (driveFiles.length) await uploadDriveFiles(driveFiles);
}

uploadButton.addEventListener("click", () => uploadInput.click());

uploadInput.addEventListener("change", async () => {
  const files = [...uploadInput.files];
  await uploadFiles(files);
  uploadInput.value = "";
});

let dragDepth = 0;
// Dragging a tile or the viewer image around the page hands the browser its own
// image back as a file — dropping it re-uploaded the photo. Anything that starts
// inside the document is our own content, never an upload.
let internalDrag = false;
window.addEventListener("dragstart", () => {
  internalDrag = true;
});
window.addEventListener("dragend", () => {
  internalDrag = false;
});
window.addEventListener("dragenter", (event) => {
  if (internalDrag) return;
  if (!state.token || !event.dataTransfer?.types?.includes("Files")) return;
  if (!MEDIA_VIEWS.has(state.view)) return;
  event.preventDefault();
  dragDepth += 1;
  dropZone.classList.add("dragging");
});
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropZone.classList.remove("dragging");
});
window.addEventListener("drop", async (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove("dragging");
  // "drop" fires before "dragend", so the flag is still set for our own content.
  // Clearing it here too keeps a missed "dragend" from blocking the next upload.
  const ownContent = internalDrag;
  internalDrag = false;
  if (ownContent) return;
  if (!state.token) return;
  if (!MEDIA_VIEWS.has(state.view)) return;
  await uploadFiles([...event.dataTransfer.files]);
});
