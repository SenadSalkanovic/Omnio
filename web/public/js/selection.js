// Multi-select for grid tiles (gallery + album detail) and the floating
// selection action bar.
import { createTemporaryShare } from "./temporary-shares.js";
import { t } from "../i18n.js";
import { state, api, apiFetch, authHeaders, downloadBlob } from "./core.js";
import { setUploadStatus, clearUploadStatusSoon, holdUploadStatus } from "./shell.js";
import { detailButton, importSelectionToAlbum, deleteSelectedAlbumItems } from "./albums.js";
import { loadMedia } from "./gallery.js";
import { loadDrive, openDriveItem, downloadDriveItem } from "./drive.js";

const checkSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`;
let selectionBar = null;
let selecting = false;

export function toggleSelectionMode() {
  selecting = !selecting;
  if (!selecting) state.selection.clear();
  updateSelectionUI();
}

// Adds the corner checkbox + selection-aware click to a tile. When anything is
// selected, tapping a tile toggles it instead of opening the viewer.
export function wireTileSelection(tile, id, onOpen) {
  tile.dataset.id = id;
  syncTileSelection(tile);
  const check = document.createElement("span");
  check.className = "tileCheck";
  check.innerHTML = checkSvg;
  check.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleSelect(id);
  });
  tile.append(check);
  tile.addEventListener("click", () => {
    if (selecting || state.selection.size) toggleSelect(id);
    else onOpen();
  });
}

function syncTileSelection(tile) {
  const selected = state.selection.has(tile.dataset.id);
  tile.classList.toggle("selected", selected);
  if (selecting || state.selection.size) tile.setAttribute("aria-pressed", String(selected));
  else tile.removeAttribute("aria-pressed");
}

function toggleSelect(id) {
  if (state.selection.has(id)) state.selection.delete(id);
  else state.selection.add(id);
  updateSelectionUI();
}

export function clearSelection() {
  selecting = false;
  state.selection.clear();
  updateSelectionUI();
}

export function updateSelectionUI() {
  document.body.classList.toggle("selecting", selecting);
  const select = document.querySelector("#selectPhotos");
  select.textContent = t(selecting ? "finish_selection" : "select_items");
  select.setAttribute("aria-pressed", String(selecting));
  document.querySelectorAll(".tile[data-id]").forEach(syncTileSelection);
  document.querySelectorAll(".driveRow[data-id]").forEach((row) => {
    const selected = state.view === "drive" && state.selection.has(row.dataset.id);
    row.classList.toggle("selected", selected);
    row.querySelector(".driveOpen").setAttribute("aria-pressed", String(selected));
  });
  renderSelectionBar();
}

function renderSelectionBar() {
  if (!selectionBar) {
    selectionBar = document.createElement("div");
    selectionBar.className = "selectionBar hidden";
    document.body.append(selectionBar);
  }
  const count = state.selection.size;
  const driveBar = document.querySelector("#driveSelectionBar");
  driveBar.classList.toggle("hidden", state.view !== "drive" || !count);
  if (state.view === "drive") {
    selectionBar.classList.add("hidden");
    driveBar.replaceChildren();
    if (!count) return;
    const picked = state.driveItems.filter((item) => state.selection.has(item.id));
    const label = document.createElement("span");
    label.className = "selectionCount";
    label.setAttribute("role", "status");
    label.textContent = t("selection_count", { n: count });
    driveBar.setAttribute("aria-label", label.textContent);
    driveBar.append(detailButton(t("action_clear"), clearSelection), label);
    if (picked.length === 1) driveBar.append(detailButton(t("action_open"), () => openDriveItem(picked[0])));
    if (picked.length && picked.every((item) => !item.isFolder)) {
      driveBar.append(detailButton(t("download"), downloadSelection));
      driveBar.append(detailButton(t("temp_share"), () => createTemporaryShare(picked.map(({ id }) => ({ kind: "drive", id })))));
    }
    driveBar.append(detailButton(t("action_delete"), deleteSelection, true));
    return;
  }
  if (!count) {
    selectionBar.classList.add("hidden");
    return;
  }
  selectionBar.classList.remove("hidden");
  selectionBar.innerHTML = "";
  const label = document.createElement("span");
  label.className = "selectionCount";
  label.textContent = t("selection_count", { n: count });
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(detailButton(t("download"), downloadSelection));
  if (state.view === "albums") {
    actions.append(detailButton(t("action_delete"), deleteSelectedAlbumItems, true));
  } else {
    actions.append(detailButton(t("temp_share"), () => createTemporaryShare([...state.selection].map((id) => ({ kind: "media", id })))));
    actions.append(detailButton(t("album_add_to"), () => importSelectionToAlbum("copy")));
    actions.append(detailButton(t("album_move_to"), () => importSelectionToAlbum("move")));
    actions.append(detailButton(t("action_delete"), deleteSelection, true));
  }
  actions.append(detailButton(t("action_clear"), clearSelection));
  selectionBar.append(label, actions);
}

// Deletes every selected photo/video. Sequential like the download above so the
// status line stays honest and a big selection doesn't open 500 sockets.
async function deleteSelection() {
  const ids = [...state.selection];
  if (!ids.length) return;
  if (!confirm(t("confirm_delete_items", { n: ids.length }))) return;
  if (state.view === "drive") {
    try {
      for (const id of ids) {
        await api(`/api/drive/${id}`, { method: "DELETE" });
        state.selection.delete(id);
      }
    } catch (error) { setUploadStatus(error.message); }
    await loadDrive();
    return;
  }
  holdUploadStatus();
  let done = 0;
  for (const id of ids) {
    setUploadStatus(t("deleting_progress", { done, total: ids.length }));
    await api(`/api/media/${id}`, { method: "DELETE" });
    done += 1;
  }
  clearSelection();
  await loadMedia();
  setUploadStatus("");
}

// Saves every selected item as its own file (no zip). Sequential so the browser
// doesn't drop the later ones and so the status line stays honest.
async function downloadSelection() {
  if (state.view === "drive") {
    try {
      for (const item of state.driveItems.filter((item) => state.selection.has(item.id) && !item.isFolder)) await downloadDriveItem(item);
    } catch (error) { setUploadStatus(error.message); }
    return;
  }
  const albumId = state.view === "albums" ? state.currentAlbum?.album?.id : null;
  const source = albumId ? state.currentAlbum.items : state.items;
  const picked = source.filter((item) => state.selection.has(item.id));
  if (!picked.length) return;
  holdUploadStatus();
  let done = 0;
  for (const item of picked) {
    setUploadStatus(t("downloading_progress", { name: item.originalName, done, total: picked.length }));
    await downloadItemFile(item, albumId);
    done += 1;
  }
  clearSelection();
  setUploadStatus(t("download_complete"));
  clearUploadStatusSoon();
}

async function downloadItemFile(item, albumId) {
  const url = albumId ? `/api/albums/${albumId}/items/${item.id}/file` : item.fileUrl;
  const response = await apiFetch(url, { headers: authHeaders() });
  if (!response.ok) return;
  downloadBlob(await response.blob(), item.originalName);
}
