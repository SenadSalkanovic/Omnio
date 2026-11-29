// Shared albums, owner side: album list, detail with contributors, share link,
// importing gallery media into an album.
import { t } from "../i18n.js";
import { lazyLoad } from "./lazy.js";
import { state, api, escapeHtml, clearObjectUrls, lazyImage, loadAuthorizedImage, resetLazyImages, loadVisibleThumbs } from "./core.js";
import {
  albumsBody,
  pageSubtitle,
  pageTitle,
  newAlbumButton,
  albumsBackButton,
  viewer,
  favoriteButton,
  deleteButton,
  downloadButton,
} from "./dom.js";
import { setUploadStatus, clearUploadStatusSoon, holdUploadStatus, subtitleForView, updateStorage } from "./shell.js";
import { driveIconSvgs } from "./drive.js";
import { wireTileSelection, clearSelection } from "./selection.js";
import { beginViewerNavigation, clearViewerSurfaces, showPhoto, showVideo, updateViewerNav } from "./viewer.js";
import { loadMedia } from "./gallery.js";

export async function loadAlbums() {
  const body = await api("/api/albums");
  state.albums = body.albums || [];
  state.currentAlbum = null;
  pageTitle.textContent = t("nav_albums");
  pageSubtitle.textContent = subtitleForView();
  renderAlbums();
}

function renderAlbums() {
  clearObjectUrls();
  newAlbumButton.classList.remove("hidden");
  albumsBackButton.classList.add("hidden");
  albumsBody.innerHTML = "";
  if (!state.albums.length) {
    albumsBody.innerHTML = `<div class="emptyState">${escapeHtml(t("album_none"))}</div>`;
    return;
  }
  const list = document.createElement("div");
  list.className = "albumList";
  for (const album of state.albums) {
    const card = document.createElement("div");
    card.className = "albumCard";
    const pending = album.pendingCount ? t("album_pending_suffix", { n: album.pendingCount }) : "";
    const summary = t("album_items_people", { items: album.itemCount, people: album.contributorCount }) + pending;
    card.innerHTML = `
      <button class="albumOpen">
        <span class="albumCover" aria-hidden="true">${driveIconSvgs.image}</span>
        <strong>${escapeHtml(album.name)}</strong>
        <span>${escapeHtml(summary)}</span>
      </button>
      <div class="actions">
        <button class="copy">${escapeHtml(t("album_copy_link"))}</button>
        <button class="delete danger">${escapeHtml(t("action_delete"))}</button>
      </div>`;
    card.querySelector(".albumOpen").addEventListener("click", () => openAlbum(album.id));
    card.querySelector(".copy").addEventListener("click", () => copyShareLink(album));
    card.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(t("album_confirm_delete", { name: album.name }))) return;
      await api(`/api/albums/${album.id}`, { method: "DELETE" });
      await loadAlbums();
    });
    list.append(card);
    if (album.itemCount) {
      const cover = card.querySelector(".albumCover");
      lazyLoad(cover, async () => {
        try {
          const { items } = await api(`/api/albums/${encodeURIComponent(album.id)}?limit=1`);
          if (!cover.isConnected || state.currentAlbum || !items?.[0]?.thumbUrl) return;
          const image = document.createElement("img");
          image.alt = "";
          await loadAuthorizedImage(image, `/api/albums/${encodeURIComponent(album.id)}/items/${encodeURIComponent(items[0].id)}/thumb`);
          if (cover.isConnected) cover.replaceChildren(image);
        } catch { /* A missing cover must not hide the album or its actions. */ }
      });
    }
  }
  albumsBody.append(list);
}

async function createAlbum() {
  const name = prompt(t("album_name_prompt"));
  if (!name?.trim()) return;
  await api("/api/albums", { method: "POST", body: JSON.stringify({ name: name.trim() }) });
  await loadAlbums();
}

function copyShareLink(album) {
  const link = `${location.origin}${album.sharePath}`;
  const done = () => {
    setUploadStatus(t("album_link_copied"));
    clearUploadStatusSoon();
  };
  if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, () => prompt(t("album_copy_link"), link));
  else prompt(t("album_copy_link"), link);
}

export async function openAlbum(id) {
  clearSelection();
  state.currentAlbum = await api(`/api/albums/${id}`);
  renderAlbumDetail();
}

function renderAlbumDetail() {
  const { album, contributors, items } = state.currentAlbum;
  clearObjectUrls();
  resetLazyImages();
  newAlbumButton.classList.add("hidden");
  albumsBackButton.classList.remove("hidden");
  albumsBody.innerHTML = "";

  const head = document.createElement("div");
  head.className = "albumDetailHead";
  pageTitle.textContent = album.name;
  const hero = document.createElement("div");
  hero.className = "albumHero";
  const heading = document.createElement("h2");
  heading.textContent = album.name;
  const first = items.find(item => item.thumbUrl);
  if (first) {
    const cover = document.createElement("img");
    cover.alt = "";
    lazyImage(cover, `/api/albums/${encodeURIComponent(album.id)}/items/${encodeURIComponent(first.id)}/thumb`);
    hero.append(cover);
  }
  hero.append(heading);
  albumsBody.append(hero);
  head.append(detailButton(t("album_copy_link"), () => copyShareLink(album)));
  head.append(
    detailButton(t(album.joinOpen ? "album_close_joining" : "album_reopen_joining"), () =>
      setAlbumJoining(album, !album.joinOpen),
    ),
  );
  albumsBody.append(head);

  // Revoked contributors are deleted on revoke now; hide any legacy rows so the
  // list doesn't pile up. Rejected ones the server already drops once their
  // appeal window is over.
  const members = contributors.filter((c) => c.status !== "revoked");
  if (members.length) {
    // <details> is the whole hide/show button — no state to track but the last
    // choice, which sticks across albums.
    const box = document.createElement("details");
    box.className = "members";
    box.open = localStorage.getItem("galleryMembersOpen") === "1";
    box.addEventListener("toggle", () => localStorage.setItem("galleryMembersOpen", box.open ? "1" : "0"));
    const summary = document.createElement("summary");
    summary.textContent = t("album_members", { n: members.length });
    const cw = document.createElement("div");
    cw.className = "contribList";
    for (const c of members) {
      const row = document.createElement("div");
      row.className = c.status === "rejected" ? "contribRow rejected" : "contribRow";
      const label = document.createElement("span");
      const device = c.deviceInfo ? `<br><small class="muted">${escapeHtml(c.deviceInfo)}</small>` : "";
      label.innerHTML = `<strong>${escapeHtml(c.name)}</strong> · ${c.status}${device}`;
      const actions = document.createElement("div");
      actions.className = "actions";
      if (c.status === "pending") {
        actions.append(detailButton(t("album_approve"), () => decideContributor(album.id, c.id, "approve")));
        actions.append(detailButton(t("album_reject"), () => decideContributor(album.id, c.id, "reject"), true));
      } else if (c.status === "approved") {
        actions.append(detailButton(t("album_revoke"), () => decideContributor(album.id, c.id, "revoke"), true));
      } else if (c.status === "rejected") {
        // Their address is banned from now on; approving is the only way back,
        // and only until the row stops being listed.
        actions.append(detailButton(t("album_approve"), () => decideContributor(album.id, c.id, "approve")));
      }
      row.append(label, actions);
      cw.append(row);
    }
    box.append(summary, cw);
    albumsBody.append(box);
  }

  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "emptyState";
    empty.textContent = t("album_no_items");
    albumsBody.append(empty);
    return;
  }
  const tiles = document.createElement("div");
  tiles.className = "tiles";
  for (const item of items) {
    const tile = document.createElement("button");
    tile.className = "tile";
    if (item.thumbUrl) {
      const img = document.createElement("img");
      tile.append(img);
      lazyImage(img, `/api/albums/${album.id}/items/${item.id}/thumb`);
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
    if (item.uploaderName) {
      const who = document.createElement("span");
      who.className = "tileWho";
      who.textContent = item.uploaderName;
      tile.append(who);
    }
    wireTileSelection(tile, item.id, () => openAlbumItem(album.id, item));
    tiles.append(tile);
  }
  albumsBody.append(tiles);
  loadVisibleThumbs();
}

export function detailButton(label, onClick, danger) {
  const b = document.createElement("button");
  b.textContent = label;
  b.className = danger ? "danger" : "secondary";
  b.addEventListener("click", onClick);
  return b;
}

async function setAlbumJoining(album, open) {
  if (!confirm(t(open ? "album_confirm_reopen" : "album_confirm_close"))) return;
  await api(`/api/albums/${album.id}/joining`, { method: "POST", body: JSON.stringify({ open }) });
  await openAlbum(album.id);
}

async function decideContributor(albumId, cid, action) {
  await api(`/api/albums/${albumId}/contributors/${cid}/${action}`, { method: "POST" });
  await openAlbum(albumId);
}

export function openAlbumItem(albumId, item, generation = beginViewerNavigation()) {
  clearViewerSurfaces(item.mediaType !== "video");
  state.selected = item;
  state.selectedType = "album";
  favoriteButton.classList.add("hidden");
  deleteButton.classList.remove("hidden");
  downloadButton.removeAttribute("href"); // never leave a stale link on the button
  // Shown first so the strip has layout to measure (see openViewer).
  if (!viewer.open) viewer.showModal();
  updateViewerNav();
  // Owner-scoped routes; videos play the 720p proxy when the server has one.
  const playPath =
    item.mediaType === "video" && item.previewUrl
      ? `/api/albums/${albumId}/items/${item.id}/preview`
      : `/api/albums/${albumId}/items/${item.id}/file`;
  downloadButton.setAttribute("download", item.originalName);
  if (item.mediaType !== "video") {
    const thumbPath = item.thumbUrl ? `/api/albums/${albumId}/items/${item.id}/thumb` : null;
    return showPhoto(
      item,
      thumbPath,
      playPath,
      (url) => {
        downloadButton.href = url;
      },
      generation,
    );
  }
  return showVideo(item, playPath, (url) => (downloadButton.href = url), generation);
}

/* ---------- importing gallery media into an album ---------- */

async function chooseAlbum() {
  if (!state.albums) {
    const body = await api("/api/albums");
    state.albums = body.albums || [];
  }
  if (!state.albums.length) {
    alert(t("album_none_yet_hint"));
    return null;
  }
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "albumPicker";
    const title = document.createElement("h3");
    title.textContent = t("album_choose");
    const list = document.createElement("div");
    list.className = "pickerList";
    for (const album of state.albums) {
      const b = document.createElement("button");
      b.className = "secondary";
      b.textContent = album.name;
      b.addEventListener("click", () => {
        resolve(album.id);
        dlg.close();
      });
      list.append(b);
    }
    const cancel = document.createElement("button");
    cancel.className = "secondary pickerCancel";
    cancel.textContent = t("action_cancel");
    cancel.addEventListener("click", () => dlg.close());
    dlg.append(title, list, cancel);
    dlg.addEventListener("close", () => {
      dlg.remove();
      resolve(null);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

export async function importSelectionToAlbum(mode) {
  const mediaIds = [...state.selection];
  if (!mediaIds.length) return;
  const albumId = await chooseAlbum();
  if (!albumId) return;
  holdUploadStatus();
  setUploadStatus(t(mode === "move" ? "album_moving" : "album_adding"));
  try {
    const body = await api(`/api/albums/${albumId}/import`, {
      method: "POST",
      body: JSON.stringify({ mediaIds, mode }),
    });
    clearSelection();
    setUploadStatus(t(mode === "move" ? "album_moved_count" : "album_added_count", { n: body.imported }));
    clearUploadStatusSoon();
    if (mode === "move") await loadMedia();
    else updateStorage(body.usage);
  } catch (error) {
    setUploadStatus(error.message);
  }
}

export async function deleteSelectedAlbumItems() {
  const album = state.currentAlbum?.album;
  const ids = [...state.selection];
  if (!album || !ids.length) return;
  if (!confirm(t("album_confirm_delete_items", { n: ids.length, name: album.name }))) return;
  for (const id of ids) {
    await api(`/api/albums/${album.id}/items/${id}`, { method: "DELETE" });
  }
  clearSelection();
  await openAlbum(album.id);
}

newAlbumButton.addEventListener("click", createAlbum);
albumsBackButton.addEventListener("click", () => {
  state.currentAlbum = null;
  clearSelection();
  renderAlbums();
});
