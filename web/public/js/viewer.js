// Full-screen viewer shared by gallery photos, drive previews and album items:
// prev/next stepping, the thumbnail strip and the action bar.
import { t } from "../i18n.js";
import { state, api, imageObjectUrls, loadAuthorizedUrl, lazyImage, loadVisibleThumbs, mediaSrc, formatBytes } from "./core.js";
import { createTemporaryShare } from "./temporary-shares.js";
import {
  viewer,
  viewerImage,
  viewerFrame,
  viewerVideo,
  viewerText,
  viewerName,
  viewerStrip,
  prevButton,
  nextButton,
  closeViewerButton,
  favoriteButton,
  deleteButton,
  downloadButton,
} from "./dom.js";
import { hasMoreMedia, loadMedia, loadMoreMedia } from "./gallery.js";
import { loadDrive, downloadDriveItem } from "./drive.js";
import { openAlbum, openAlbumItem } from "./albums.js";
import { clearVideoSubtitles, showVideoSubtitles } from "./video-subtitles.js";

const viewerInfo = document.querySelector("#viewerInfo");
const viewerInfoButton = document.querySelector("#viewerInfoButton");
const viewerShareButton = document.querySelector("#viewerShareButton");

let navigationGeneration = 0;
let steppingGeneration = 0;
let videoSession = new AbortController();
export const viewerVideoSignal = () => videoSession.signal;

export function beginViewerNavigation() {
  steppingGeneration = 0;
  return ++navigationGeneration;
}

export function isViewerNavigationCurrent(generation, item) {
  return generation === navigationGeneration && viewer.open && state.selected?.id === item.id;
}

export function openViewer(item, generation = beginViewerNavigation()) {
  clearViewerSurfaces(item.mediaType !== "video");
  state.selected = item;
  state.selectedType = "photo";
  downloadButton.removeAttribute("href");
  downloadButton.setAttribute("download", item.originalName);
  let ready;
  if (item.mediaType === "video") {
    // Play the 720p proxy when the server has one; download keeps the original.
    ready = showVideo(
      item,
      item.previewUrl || item.fileUrl,
      (url) => (downloadButton.href = mediaSrc(item.fileUrl) || url),
      generation,
      { subtitlesPath: `/api/media/${encodeURIComponent(item.id)}/subtitles` },
    );
  } else {
    ready = showPhoto(item, item.thumbUrl, item.fileUrl, (url) => (downloadButton.href = url), generation);
  }
  favoriteButton.classList.remove("hidden");
  deleteButton.classList.remove("hidden");
  favoriteButton.querySelector("span").textContent = item.favorite ? t("unfavorite") : t("favorite");
  // Shown before the strip is measured: a closed dialog has no layout, so its
  // thumbnails could not tell on-screen from off-screen.
  if (!viewer.open) viewer.showModal();
  updateViewerNav();
  return ready;
}

/**
 * Paints a photo into the viewer. The original is megabytes and nothing shows
 * until every byte has arrived — on a slow link that is seconds of black screen
 * that reads as the viewer being stuck, and stepping on looks just as dead.
 * The thumbnail is already in the browser cache from the grid, so the current
 * photo stays put only until that thumbnail has decoded. The original replaces
 * it later, once it has decoded too.
 * `onUrl` gets the original's URL as soon as it is known (before the decode).
 */
export async function showPhoto(item, thumbUrl, fullUrl, onUrl, generation) {
  // Stepping is faster than a big download: anything that arrives for a photo
  // the viewer has already left must not paint over the current one.
  const stale = () => !isViewerNavigationCurrent(generation, item);
  let sharp = false;
  const fullTask = (async () => {
    const url = await loadAuthorizedUrl(fullUrl);
    if (!url) return false;
    if (stale()) {
      releaseViewerUrl(url);
      return false;
    }
    onUrl?.(url);
    const full = new Image();
    full.src = url;
    try {
      await full.decode();
    } catch {
      // The original may still be downloadable even when it cannot be previewed.
      if (!onUrl) releaseViewerUrl(url);
      return false;
    }
    if (stale()) {
      releaseViewerUrl(url);
      return false;
    }
    sharp = true;
    displayViewerImage(url);
    return true;
  })().catch(() => false);

  if (thumbUrl) {
    const url = await loadAuthorizedUrl(thumbUrl).catch(() => null);
    if (url && (sharp || stale())) {
      releaseViewerUrl(url);
    } else if (url) {
      const thumb = new Image();
      thumb.src = url;
      let decoded = true;
      try {
        await thumb.decode();
      } catch {
        decoded = false;
      }
      if (decoded && !sharp && !stale()) {
        displayViewerImage(url);
        return true;
      }
      releaseViewerUrl(url);
    }
  }

  if ((await fullTask) || stale()) return true;
  viewerImage.classList.add("hidden");
  viewerText.textContent = t("no_preview");
  viewerText.classList.remove("hidden");
  return false;
}

export async function showVideo(item, sourceUrl, onUrl, generation, { subtitlesPath, reportFailure = true } = {}) {
  const signal = viewerVideoSignal();
  const url = await loadAuthorizedUrl(sourceUrl, { signal }).catch(() => null);
  if (!url) {
    if (reportFailure && isViewerNavigationCurrent(generation, item)) {
      viewerText.textContent = t("no_preview");
      viewerText.classList.remove("hidden");
    }
    return false;
  }
  if (!isViewerNavigationCurrent(generation, item)) {
    releaseViewerUrl(url);
    return false;
  }
  onUrl?.(url);
  viewerVideo.src = url;
  viewerVideo.classList.remove("hidden");
  const result = await waitForVideoPreview(signal);
  if (!isViewerNavigationCurrent(generation, item)) {
    releaseViewerUrl(url);
    return false;
  }
  if (result === "loadeddata" || viewerVideo.readyState >= 2) {
    viewerText.classList.add("hidden");
    if (subtitlesPath) void showVideoSubtitles(viewerVideo, subtitlesPath);
    return true;
  }
  viewerVideo.classList.add("hidden");
  if (reportFailure) {
    viewerText.textContent = t("no_preview");
    viewerText.classList.remove("hidden");
  }
  return false;
}

// Only the new source's own events count. `abort` and `emptied` belong to the
// teardown of the previous item: clearViewerSurfaces() calls load(), which
// *queues* an emptied task, and a same-origin URL resolves in a microtask — so
// that stale event lands after these listeners attach and every video reported
// itself as unplayable.
function waitForVideoPreview(signal) {
  if (viewerVideo.readyState >= 2) return Promise.resolve("loadeddata");
  return new Promise((resolve) => {
    const events = ["loadeddata", "error"];
    const done = (event) => {
      for (const name of events) viewerVideo.removeEventListener(name, done);
      signal.removeEventListener("abort", done);
      resolve(event.type);
    };
    for (const name of events) viewerVideo.addEventListener(name, done);
    signal.addEventListener("abort", done, { once: true });
  });
}

function releaseViewerUrl(url) {
  if (!url?.startsWith("blob:") || !imageObjectUrls.delete(url)) return;
  URL.revokeObjectURL(url);
}

function displayViewerImage(url) {
  const previous = viewerImage.src;
  viewerImage.src = url;
  viewerImage.classList.remove("hidden");
  if (previous !== url) releaseViewerUrl(previous);
}

// The list the viewer steps through: photos walk the filtered grid, album items
// walk the open album. Drive files have no siblings to walk.
function viewerList() {
  if (state.selectedType === "photo") return state.visible;
  if (state.selectedType === "album") return state.currentAlbum?.items || [];
  return [];
}

function openInViewer(item, generation) {
  if (state.selectedType === "album") return openAlbumItem(state.currentAlbum.album.id, item, generation);
  return openViewer(item, generation);
}

// True while the gallery still has items it has not fetched: the grid only holds
// what has been paged in, and a modal viewer blocks the page scroll that would
// fetch more.
function morePagesAhead() {
  return state.selectedType === "photo" && hasMoreMedia();
}

// One decoded preview per step: repeated clicks while it loads are ignored
// instead of starting a queue of obsolete image requests.
async function stepViewer(delta) {
  if (steppingGeneration) return;
  const generation = ++navigationGeneration;
  steppingGeneration = generation;
  try {
    const at = (list) => list[list.findIndex((item) => item.id === state.selected?.id) + delta];
    let list = viewerList();
    let next = at(list);
    // Stepping off the end of the loaded page used to stop the viewer dead. A
    // filtered view (videos, favorites) can need several pages before the next
    // match shows up, so keep pulling until one does or the library runs out.
    while (!next && delta > 0 && morePagesAhead()) {
      const loaded = state.items.length;
      await loadMoreMedia();
      if (generation !== navigationGeneration || !viewer.open) return;
      // A page that added nothing means the request failed — stop instead of
      // spinning on it; the next press retries.
      if (state.items.length === loaded) break;
      list = viewerList();
      next = at(list);
    }
    if (next) await openInViewer(next, generation);
  } finally {
    if (steppingGeneration === generation) steppingGeneration = 0;
  }
}

export function updateViewerNav() {
  const item = state.selected;
  viewerShareButton.classList.toggle("hidden", !item || state.selectedType === "album");
  document.querySelector("#viewerInfoName").textContent = item?.originalName || "";
  document.querySelector("#viewerInfoDetails").textContent = item ? [
    item.width && item.height ? `${item.width} × ${item.height}` : "",
    item.sizeBytes != null ? formatBytes(item.sizeBytes) : "",
    item.takenAt || item.uploadedAt || "",
  ].filter(Boolean).join(" · ") : "";
  const list = viewerList();
  const index = list.findIndex((item) => item.id === state.selected?.id);
  prevButton.classList.toggle("hidden", index <= 0);
  nextButton.classList.toggle("hidden", index < 0 || (index >= list.length - 1 && !morePagesAhead()));
  renderViewerStrip(list, index);
}

// Rebuilt only when the list itself changes — stepping just moves the highlight,
// so thumbs aren't refetched on every swipe.
function renderViewerStrip(list, index) {
  viewerStrip.classList.toggle("hidden", list.length < 2);
  const albumId = state.selectedType === "album" ? state.currentAlbum?.album?.id : null;
  const key = list.length ? `${state.selectedType}:${albumId}:${list.length}:${list[0].id}` : "";
  if (viewerStrip.dataset.key !== key) {
    viewerStrip.dataset.key = key;
    viewerStrip.replaceChildren();
    for (const item of list) {
      const thumb = document.createElement("button");
      thumb.className = "stripThumb";
      thumb.dataset.id = item.id;
      thumb.title = item.originalName;
      const url = albumId ? `/api/albums/${albumId}/items/${item.id}/thumb` : item.thumbUrl;
      if (url) {
        const img = document.createElement("img");
        thumb.append(img);
        lazyImage(img, url);
      }
      thumb.addEventListener("click", () => openInViewer(item));
      viewerStrip.append(thumb);
    }
  }
  for (const thumb of viewerStrip.children) {
    const current = thumb.dataset.id === list[index]?.id;
    thumb.classList.toggle("current", current);
    if (current) thumb.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }
  loadVisibleThumbs();
}

export function clearViewerSurfaces(keepImage = false) {
  videoSession.abort();
  videoSession = new AbortController();
  clearVideoSubtitles();
  const retry = document.querySelector("#viewerVideoRetry");
  retry.hidden = true;
  retry.onclick = null;
  // The video element lives in the dialog for the whole session, so it never
  // gets the "removed from the document" pause — dropping its src alone leaves
  // the audio playing after the viewer closes. pause() + load() stops it and
  // drops the buffered stream.
  viewerVideo.pause();
  for (const el of [viewerImage, viewerFrame, viewerVideo]) {
    if (keepImage && el === viewerImage) continue;
    // Viewer blobs can be whole videos — release them as soon as the surface
    // clears instead of waiting for the next grid render.
    releaseViewerUrl(el.src);
    el.removeAttribute("src");
    el.classList.add("hidden");
  }
  viewerVideo.load();
  if (!keepImage || downloadButton.href !== viewerImage.src) releaseViewerUrl(downloadButton.href);
  downloadButton.removeAttribute("href");
  viewerText.textContent = "";
  viewerText.classList.remove("videoStatus");
  viewerText.classList.add("hidden");
  // Only Drive re-fills this — photos and album items show no filename.
  viewerName.textContent = "";
}

/* ---------- viewer chrome + action bar ---------- */

closeViewerButton.addEventListener("click", () => viewer.close());

viewer.addEventListener("close", () => {
  beginViewerNavigation();
  clearViewerSurfaces();
  // Strip blobs die with the next grid render, so rebuild it on every open.
  viewerStrip.replaceChildren();
  viewerStrip.dataset.key = "";
});

viewerImage.addEventListener("error", () => {
  if (!viewer.open || viewerImage.classList.contains("hidden")) return;
  viewerImage.classList.add("hidden");
  viewerText.textContent = t("no_preview");
  viewerText.classList.remove("hidden");
});

prevButton.addEventListener("click", () => stepViewer(-1));
nextButton.addEventListener("click", () => stepViewer(1));

window.addEventListener("keydown", (event) => {
  if (!viewer.open || event.target?.closest?.("select, input, video") || viewerList().length < 2) return;
  if (event.key === "ArrowLeft") stepViewer(-1);
  if (event.key === "ArrowRight") stepViewer(1);
});

downloadButton.addEventListener("click", (event) => {
  const item = state.selected;
  if (state.selectedType !== "drive" || !item || downloadButton.getAttribute("href") !== "#") return;
  event.preventDefault();
  void downloadDriveItem(item);
});

favoriteButton.addEventListener("click", async () => {
  if (!state.selected || state.selectedType !== "photo") return;
  const response = await api(`/api/media/${state.selected.id}`, {
    method: "PATCH",
    body: JSON.stringify({ favorite: !state.selected.favorite }),
  });
  state.selected = response.item;
  await loadMedia();
  openViewer(state.selected);
});

deleteButton.addEventListener("click", async () => {
  if (!state.selected) return;
  if (state.selectedType === "drive") {
    await api(`/api/drive/${state.selected.id}`, { method: "DELETE" });
    viewer.close();
    await loadDrive();
    return;
  }
  if (state.selectedType === "album") {
    const album = state.currentAlbum.album;
    if (!confirm(t("album_confirm_delete_item", { name: album.name }))) return;
    await api(`/api/albums/${album.id}/items/${state.selected.id}`, { method: "DELETE" });
    viewer.close();
    await openAlbum(album.id);
    return;
  }
  await api(`/api/media/${state.selected.id}`, { method: "DELETE" });
  viewer.close();
  await loadMedia();
});

viewerInfoButton.addEventListener("click", () => {
  viewerInfo.hidden = !viewerInfo.hidden;
  viewerInfoButton.setAttribute("aria-expanded", String(!viewerInfo.hidden));
});
viewerShareButton.addEventListener("click", () => {
  if (!state.selected || state.selectedType === "album") return;
  const item = { kind: state.selectedType === "drive" ? "drive" : "media", id: state.selected.id };
  viewer.close();
  createTemporaryShare([item]);
});
