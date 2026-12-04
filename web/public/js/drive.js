// Drive: breadcrumb listing, chunked resumable uploads, ranged downloads, preview.
import { clearSelection, updateSelectionUI } from "./selection.js";
import { lazyLoad, cancelLazy } from "./lazy.js";
import { t, currentLang } from "../i18n.js";
import { state, api, apiFetch, authHeaders, downloadBlob, mediaSrc, escapeHtml, formatBytes, imageObjectUrls } from "./core.js";
import {
  driveList,
  drivePath,
  driveEmpty,
  driveUploadInput,
  driveUploadButton,
  driveRootButton,
  driveFolderButton,
  search,
  viewer,
  viewerName,
  viewerText,
  viewerImage,
  viewerFrame,
  favoriteButton,
  deleteButton,
  downloadButton,
} from "./dom.js";
import { setUploadStatus, clearUploadStatusSoon, holdUploadStatus, updateStorage } from "./shell.js";
import { beginViewerNavigation, isViewerNavigationCurrent, clearViewerSurfaces, showVideo, updateViewerNav, viewerVideoSignal } from "./viewer.js";

export async function loadDrive() {
  const suffix = state.driveParentId ? `?parentId=${encodeURIComponent(state.driveParentId)}` : "";
  const [response, sessions] = await Promise.all([api(`/api/drive${suffix}`), api("/api/drive/uploads")]);
  pendingDriveUploads = sessions.uploads || [];
  state.driveItems = response.items || [];
  state.drivePath = response.path || [];
  clearSelection();
  updateStorage(response.usage);
  renderDrive();
}

let pendingDriveUploads = [];
const drivePreviewUrls = new Set();
let drivePreviewController = new AbortController();
let driveListMode = false;

export function clearDrivePreviews() {
  drivePreviewController.abort();
  drivePreviewController = new AbortController();
  driveList.querySelectorAll(".drivePreview").forEach(cancelLazy);
  for (const url of drivePreviewUrls) URL.revokeObjectURL(url);
  drivePreviewUrls.clear();
}

function loadDriveCard(preview, item) {
  const kind = driveIconClass(item);
  // shortcut: full files up to 8 MiB only; larger files keep their type icon until a server thumbnail endpoint exists.
  if (!["image", "text", "pdf"].includes(kind) || !item.fileUrl || item.sizeBytes > 8 * 1024 * 1024) return;
  const signal = drivePreviewController.signal;
  lazyLoad(preview, async () => {
    try {
      const response = await apiFetch(item.fileUrl, { headers: { ...authHeaders(), ...(kind === "text" ? { Range: "bytes=0-4095" } : {}) }, signal });
      if (!response.ok || signal.aborted || !preview.isConnected) return;
      if (kind === "text") {
        const pre = document.createElement("pre");
        pre.textContent = (await response.text()).slice(0, 1500);
        if (!signal.aborted && preview.isConnected) preview.replaceChildren(pre);
      } else {
        const blob = await response.blob();
        if (signal.aborted || !preview.isConnected) return;
        const url = URL.createObjectURL(kind === "pdf" ? new Blob([blob], { type: "application/pdf" }) : blob);
        drivePreviewUrls.add(url);
        const media = document.createElement(kind === "pdf" ? "iframe" : "img");
        if (kind === "pdf") { media.title = item.originalName; media.tabIndex = -1; }
        else { media.alt = ""; media.draggable = false; }
        media.src = url + (kind === "pdf" ? "#page=1&toolbar=0&navpanes=0&scrollbar=0" : "");
        preview.replaceChildren(media);
      }
    } catch { /* Keep the type icon if the browser or server cannot preview this file. */ }
  });
}

export function renderDrive() {
  clearDrivePreviews();
  driveList.classList.toggle("listMode", driveListMode);
  driveList.innerHTML = "";
  drivePath.innerHTML = "";
  const root = document.createElement("button");
  root.textContent = t("my_drive");
  root.addEventListener("click", async () => {
    state.driveParentId = null;
    await loadDrive();
  });
  drivePath.append(root);
  for (const folder of state.drivePath) {
    const sep = document.createElement("span");
    sep.textContent = "/";
    const crumb = document.createElement("button");
    crumb.textContent = folder.originalName;
    crumb.addEventListener("click", async () => {
      state.driveParentId = folder.id;
      await loadDrive();
    });
    drivePath.append(sep, crumb);
  }
  const term = search.value.trim().toLowerCase();
  const items = state.driveItems.filter((item) => !term || item.originalName.toLowerCase().includes(term));
  for (const id of state.selection) if (!items.some((item) => item.id === id)) state.selection.delete(id);
  for (const item of items) {
    const row = document.createElement("div");
    row.className = `driveRow${item.isFolder ? " folder" : ""}`;
    row.dataset.id = item.id;
    row.innerHTML = `
      <button class="driveOpen" title="${escapeHtml(item.originalName)}">
        <span class="driveName"><span class="driveIcon ${driveIconClass(item)}">${driveIconSvg(item)}</span><strong>${escapeHtml(item.originalName)}</strong></span>
        <span class="drivePreview" aria-hidden="true">${driveIconSvg(item)}</span>
      </button>
      <div class="driveMeta">${escapeHtml(driveSubtitle(item))}</div>
    `;
    row.addEventListener("click", (event) => {
      if (event.detail > 1) return;
      const toggle = event.ctrlKey || event.metaKey;
      const selected = state.selection.has(item.id);
      if (!toggle) state.selection.clear();
      if (toggle && selected) state.selection.delete(item.id);
      else state.selection.add(item.id);
      updateSelectionUI();
    });
    row.addEventListener("dblclick", () => openDriveItem(item));
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") { event.preventDefault(); openDriveItem(item); }
      if (event.key === "Escape") { clearSelection(); }
    });
    if (!item.isFolder && !driveListMode) loadDriveCard(row.querySelector(".drivePreview"), item);
    driveList.append(row);
  }
  for (const session of pendingDriveUploads) {
    const row = document.createElement("div");
    row.className = "driveRow";
    const label = document.createElement("span");
    label.textContent = `${session.originalName} — ${formatBytes(session.uploadedBytes)} / ${formatBytes(session.sizeBytes)}`;
    const cancel = document.createElement("button");
    cancel.textContent = t("action_cancel");
    cancel.addEventListener("click", async () => {
      try {
        await api(`/api/drive/uploads/${session.id}`, { method: "DELETE" });
        await loadDrive();
      } catch (error) { setUploadStatus(error.message); }
    });
    row.append(label, cancel);
    driveList.append(row);
  }
  driveEmpty.classList.toggle("hidden", items.length + pendingDriveUploads.length > 0);
  updateSelectionUI();
}

export async function openDriveItem(item) {
  if (item.isFolder) {
    state.driveParentId = item.id;
    await loadDrive();
    return;
  }
  await previewDriveItem(item);
}

function driveSubtitle(item) {
  const date = new Date(item.uploadedAt).toLocaleString(currentLang());
  return item.isFolder ? t("modified", { date }) : t("size_modified", { size: formatBytes(item.sizeBytes), date });
}

function driveIconClass(item) {
  if (item.isFolder) return "folder";
  if (item.mimeType === "application/pdf" || item.originalName.toLowerCase().endsWith(".pdf")) return "pdf";
  if (item.mimeType?.startsWith("image/")) return "image";
  if (item.mimeType?.startsWith("video/") || /\.(mkv|mp4)$/i.test(item.originalName)) return "video";
  if (item.mimeType?.startsWith("text/")) return "text";
  if (item.originalName.toLowerCase().endsWith(".zip")) return "zip";
  return "file";
}

export const driveIconSvgs = {
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.2 3.9A2 2 0 0 0 7.5 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  pdf: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M9 15h6"/><path d="M9 11h2"/></svg>`,
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.5-3.5a2 2 0 0 0-2.8 0L6 20"/></svg>`,
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="4"/><path d="m10 9 5 3-5 3Z"/></svg>`,
  text: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/></svg>`,
  zip: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M12 5v2m0 2v2m0 2v2"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>`,
};

function driveIconSvg(item) {
  return driveIconSvgs[driveIconClass(item)] || driveIconSvgs.file;
}

/* ---------- transfers ---------- */

export async function uploadDriveFiles(files) {
  if (!files.length) return;
  holdUploadStatus();
  setUploadStatus(t("uploading", { done: 0, total: files.length }), 0);
  for (const [index, file] of files.entries()) {
    const sessionResponse = await apiFetch("/api/drive/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        originalName: file.name,
        mimeType: file.type || "application/octet-stream",
        sizeBytes: file.size,
        parentId: state.driveParentId,
      }),
    });
    if (!sessionResponse.ok) {
      const body = await sessionResponse.json().catch(() => ({}));
      setUploadStatus(body.error || t("upload_failed"));
      return;
    }
    const session = await sessionResponse.json();
    let completed = false;
    try {
      const chunkSize = session.chunkSize || 4 * 1024 * 1024;
      let offset = 0;
      while (offset < file.size) {
        const chunk = file.slice(offset, offset + chunkSize);
        const chunkResponse = await apiFetch(`/api/drive/uploads/${session.uploadId}/chunk`, {
          method: "PUT",
          headers: {
            ...authHeaders(),
            "Content-Type": "application/octet-stream",
            "X-Chunk-Offset": String(offset),
          },
          body: chunk,
        });
        if (chunkResponse.status === 409) {
          const body = await chunkResponse.json().catch(() => ({}));
          const expectedOffset = Number(body.expectedOffset || -1);
          if (expectedOffset > offset && expectedOffset <= file.size) {
            offset = expectedOffset;
            continue;
          }
          setUploadStatus(body.error || t("upload_failed"));
          return;
        }
        if (!chunkResponse.ok) {
          const body = await chunkResponse.json().catch(() => ({}));
          setUploadStatus(body.error || t("upload_failed"));
          return;
        }
        const chunkResult = await chunkResponse.json().catch(() => ({}));
        offset = Math.max(offset + chunk.size, Number(chunkResult.uploadedBytes || 0));
        const pct = Math.floor((offset / file.size) * 100);
        setUploadStatus(
          t("uploading_pct", { done: index + 1, total: files.length, pct }),
          (index + offset / file.size) / files.length,
        );
      }
      const completeResponse = await apiFetch(`/api/drive/uploads/${session.uploadId}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: "{}",
      });
      if (!completeResponse.ok) {
        const body = await completeResponse.json().catch(() => ({}));
        setUploadStatus(body.error || t("upload_failed"));
        return;
      }
      completed = true;
      setUploadStatus(t("uploading", { done: index + 1, total: files.length }), (index + 1) / files.length);
    } catch (error) {
      setUploadStatus(error.message || t("upload_failed"));
      return;
    } finally {
      if (!completed) {
        await api(`/api/drive/uploads/${session.uploadId}`, { method: "DELETE" }).catch(() => undefined);
        await loadDrive().catch(() => undefined);
      }
    }
  }
  setUploadStatus("");
  await loadDrive();
}

export async function downloadDriveItem(item) {
  const direct = mediaSrc(item.fileUrl);
  if (direct) {
    const link = document.createElement("a");
    link.href = direct;
    link.download = item.originalName;
    document.body.append(link);
    link.click();
    link.remove();
    return;
  }
  // shortcut: cross-origin webviews keep the blob fallback until a native disk-download API is available.
  const chunkSize = 4 * 1024 * 1024;
  const chunks = [];
  let offset = 0;
  holdUploadStatus();
  setUploadStatus(t("downloading", { name: item.originalName }), 0);
  while (offset < item.sizeBytes) {
    const end = Math.min(offset + chunkSize - 1, item.sizeBytes - 1);
    const response = await apiFetch(item.fileUrl, {
      headers: { ...authHeaders(), Range: `bytes=${offset}-${end}` },
    });
    if (!response.ok && response.status !== 206) {
      setUploadStatus(t("download_failed"));
      return;
    }
    chunks.push(await response.arrayBuffer());
    offset = end + 1;
    setUploadStatus(
      t("downloading_progress", {
        name: item.originalName,
        done: formatBytes(offset),
        total: formatBytes(item.sizeBytes),
      }),
      offset / item.sizeBytes,
    );
  }
  downloadBlob(new Blob(chunks, { type: item.mimeType || "application/octet-stream" }), item.originalName);
  setUploadStatus(t("download_complete"), 1);
  clearUploadStatusSoon();
}

async function previewDriveItem(item) {
  if (!item.fileUrl) return;
  const generation = beginViewerNavigation();
  clearViewerSurfaces();
  state.selected = item;
  state.selectedType = "drive";
  viewerName.textContent = item.originalName;
  favoriteButton.classList.add("hidden");
  deleteButton.classList.remove("hidden");
  updateViewerNav();
  viewerText.textContent = t("preview_unavailable");
  viewerText.classList.remove("hidden");
  if (!viewer.open) viewer.showModal();
  if (driveIconClass(item) === "video") {
    downloadButton.href = mediaSrc(item.fileUrl) || "#";
    downloadButton.download = item.originalName;
    await previewDriveVideo(item, generation);
    return;
  }
  let response;
  try { response = await apiFetch(item.fileUrl, { headers: authHeaders() }); } catch { return; }
  if (!response.ok || !isViewerNavigationCurrent(generation, item)) return;
  const type = driveIconClass(item) === "pdf" ? "application/pdf" : item.mimeType || "application/octet-stream";
  if (type.startsWith("text/")) {
    const text = await response.text();
    if (!isViewerNavigationCurrent(generation, item)) return;
    const objectUrl = URL.createObjectURL(new Blob([text], { type }));
    imageObjectUrls.add(objectUrl);
    viewerText.textContent = text;
    viewerText.classList.remove("hidden");
    downloadButton.href = objectUrl;
    downloadButton.setAttribute("download", item.originalName);
  } else {
    const blob = await response.blob();
    if (!isViewerNavigationCurrent(generation, item)) return;
    const objectUrl = URL.createObjectURL(type === "application/pdf" ? new Blob([blob], { type }) : blob);
    imageObjectUrls.add(objectUrl);
    downloadButton.href = objectUrl;
    downloadButton.setAttribute("download", item.originalName);
    if (type.startsWith("image/")) {
      viewerText.classList.add("hidden");
      viewerImage.src = objectUrl;
      viewerImage.classList.remove("hidden");
    } else if (type === "application/pdf" || item.originalName.toLowerCase().endsWith(".pdf")) {
      viewerText.classList.add("hidden");
      viewerFrame.src = objectUrl;
      viewerFrame.classList.remove("hidden");
    } else {
      viewerText.textContent = t("preview_unavailable");
    }
  }
  if (!viewer.open) viewer.showModal();
}

async function previewDriveVideo(item, generation) {
  const path = `/api/drive/${encodeURIComponent(item.id)}`;
  const signal = viewerVideoSignal();
  const current = () => isViewerNavigationCurrent(generation, item) && !signal.aborted;
  const options = { subtitlesPath: `${path}/subtitles`, reportFailure: false };
  viewerText.classList.add("videoStatus");
  viewerText.textContent = t("video_loading");
  if (await showVideo(item, item.fileUrl, null, generation, options) || !current()) return;

  if (/\.(mkv|mp4)$/i.test(item.originalName) || ["video/mp4", "video/x-matroska"].includes(item.mimeType)) {
    viewerText.textContent = t("video_preparing");
    try {
      const preview = `${path}/video-preview`;
      let { status } = await api(preview, { method: "POST", signal });
      while (current() && status === "preparing") {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (!current()) return;
        ({ status } = await api(preview, { signal }));
      }
      if (current() && status === "ready" && await showVideo(item, `${preview}/file`, null, generation, options)) return;
    } catch {
      // The original stays available even if a preview cannot be prepared.
    }
  }
  if (!current()) return;
  viewerText.textContent = t("preview_unavailable");
  const retry = document.querySelector("#viewerVideoRetry");
  retry.hidden = false;
  retry.onclick = () => void previewDriveItem(item);
}

driveUploadButton.addEventListener("click", () => driveUploadInput.click());

driveUploadInput.addEventListener("change", async () => {
  await uploadDriveFiles([...driveUploadInput.files]);
  driveUploadInput.value = "";
});

driveRootButton.addEventListener("click", async () => {
  state.driveParentId = null;
  await loadDrive();
});

driveFolderButton.addEventListener("click", async () => {
  const name = prompt(t("folder_name_prompt"));
  if (!name?.trim()) return;
  await api("/api/drive/folders", {
    method: "POST",
    body: JSON.stringify({ name: name.trim(), parentId: state.driveParentId }),
  });
  await loadDrive();
});

for (const [id, list] of [["driveGridView", false], ["driveListView", true]]) {
  document.querySelector(`#${id}`)?.addEventListener("click", () => {
    driveListMode = list;
    document.querySelector("#driveGridView").setAttribute("aria-pressed", String(!list));
    document.querySelector("#driveListView").setAttribute("aria-pressed", String(list));
    renderDrive();
  });
}
