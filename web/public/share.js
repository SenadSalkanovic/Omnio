// Outsider PWA for shared albums. The token (from the link fragment or, on a
// home-screen launch, localStorage) is sent in both X-Album-Token and
// X-Share-Token; the server figures out which it is.
import { lazyLoad, loadVisible, resetLazy } from "./js/lazy.js";

const screen = document.getElementById("screen");
const filePicker = document.getElementById("filePicker");
const objectUrls = new Set();
let token = readToken();
let items = [];
let pollTimer = null;

init();

function readToken() {
  const fromHash = location.hash.replace(/^#/, "").trim();
  if (fromHash) {
    localStorage.setItem("albumToken", fromHash);
    return fromHash;
  }
  return localStorage.getItem("albumToken") || "";
}

function setToken(next) {
  token = next;
  localStorage.setItem("albumToken", next);
  // Rewrite to the personal link so refresh / add-to-home keeps working.
  history.replaceState(null, "", `/a#${next}`);
}

function authHeaders(extra) {
  return { "X-Album-Token": token, "X-Share-Token": token, ...(extra || {}) };
}

async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  if (!token) return renderMessage("Invalid link", "This link is missing its album code.");
  renderMessage("Loading…", "");
  await refresh();
}

async function refresh() {
  let data;
  try {
    const res = await fetch("/api/share/album", { headers: authHeaders() });
    if (res.status === 404) return renderMessage("Album not found", "This link is no longer valid.");
    data = await res.json();
  } catch {
    return renderMessage("Offline", "Could not reach the album. Check your connection.");
  }
  route(data);
}

function route(data) {
  clearTimeout(pollTimer);
  if (data.role === "share") {
    return data.joinOpen
      ? renderJoin(data)
      : renderMessage("Link closed", "This album is no longer accepting new people.");
  }
  if (data.role === "contributor") {
    if (data.status === "approved") return renderAlbum(data);
    if (data.status === "pending") return renderPending(data);
    return renderMessage("Access removed", "Your access to this album was removed.");
  }
  return renderMessage("Invalid link", "This link is not valid.");
}

/* ---------- screens ---------- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

function renderMessage(title, body) {
  releaseUrls();
  screen.replaceChildren(
    el(
      "div",
      { class: "center" },
      el("div", { class: "card" }, el("h1", { text: title }), body ? el("p", { text: body }) : null),
    ),
  );
}

function renderJoin(data) {
  releaseUrls();
  const input = el("input", { type: "text", placeholder: "Your name", "aria-label": "Your name", maxlength: "60", autocomplete: "name" });
  const button = el("button", { class: "primary", text: "Request access" });
  const note = el("p", { class: "status" });
  button.addEventListener("click", async () => {
    const name = input.value.trim();
    if (!name) {
      note.textContent = "Please enter your name.";
      return;
    }
    button.disabled = true;
    note.textContent = "Sending…";
    try {
      const res = await fetch("/api/share/join", {
        method: "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ name, device: await describeDevice() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Could not request access.");
      setToken(body.albumToken);
      renderPending({ name: data.name, yourName: body.name });
    } catch (error) {
      button.disabled = false;
      note.textContent = error.message;
    }
  });
  screen.replaceChildren(
    el(
      "div",
      { class: "center inviteCenter" },
      el("div", { class: "inviteArt" }, el("div", { class: "inviteCaption" }, el("h2", { text: data.name }), el("p", { text: "A shared space for your moments." }))),
      el(
        "div",
        { class: "card inviteForm" },
        el("h1", { text: data.name }),
        el("p", { text: "Add your photos and videos to this shared album. Enter your name to request access." }),
        input,
        button,
        note,
      ),
    ),
  );
}

function renderPending(data) {
  releaseUrls();
  screen.replaceChildren(
    el(
      "div",
      { class: "center" },
      el(
        "div",
        { class: "card" },
        el("div", { class: "big", text: "⏳" }),
        el("h1", { text: "Waiting for approval" }),
        el("p", {
          text: `You asked to join “${data.name}” as ${data.yourName || "a guest"}. The album owner will approve you shortly — keep this page or add it to your home screen.`,
        }),
      ),
    ),
  );
  pollTimer = setTimeout(refresh, 8000);
}

let selectMode = false;
const selected = new Set();

async function renderAlbum(data) {
  releaseUrls();
  selectMode = false;
  selected.clear();
  const grid = el("div", { class: "grid" });
  const status = el("div", { class: "status" });
  const bar = el("span");
  const progress = el("div", { class: "progress" }, bar);
  const topbar = el("div", { class: "topbar" });
  const fab = el("button", {
    class: "fab",
    html: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
  });
  fab.append(document.createTextNode("Add"));
  fab.addEventListener("click", () => filePicker.click());

  function paintTopbar() {
    if (selectMode) {
      topbar.replaceChildren(
        iconBtn("close", () => exitSelect()),
        el("h1", { text: `${selected.size} selected` }),
        textBtn("Download", () => downloadSelected(status), selected.size === 0),
      );
    } else {
      topbar.replaceChildren(
        el("h1", { text: data.name }),
        el("span", { class: "you", text: data.yourName || "" }),
        items.length ? textBtn("Select", () => enterSelect()) : null,
        items.length ? textBtn("Download all", () => downloadItems(items, status)) : null,
      );
    }
  }
  function enterSelect() {
    selectMode = true;
    selected.clear();
    paintTopbar();
    renderGrid(grid);
  }
  function exitSelect() {
    selectMode = false;
    selected.clear();
    paintTopbar();
    renderGrid(grid);
  }
  renderAlbum.repaint = paintTopbar;

  screen.replaceChildren(topbar, status, progress, grid, fab);
  filePicker.onchange = async () => {
    const picked = [...filePicker.files];
    filePicker.value = "";
    await uploadFiles(picked, status, bar);
  };
  await loadItems(grid);
  paintTopbar();

  async function loadItems(target) {
    const res = await fetch("/api/share/items", { headers: authHeaders() });
    if (!res.ok) return;
    items = (await res.json()).items || [];
    renderGrid(target || grid);
    paintTopbar();
  }
  renderAlbum.reload = loadItems;
}

function renderGrid(grid) {
  grid.replaceChildren();
  resetLazy();
  if (!items.length) {
    grid.append(el("div", { class: "empty", text: "No photos yet. Tap Add to upload the first ones." }));
    return;
  }
  items.forEach((item, index) => {
    const tile = el("button", { class: "tile" });
    if (item.thumbUrl) {
      const img = el("img", { alt: item.originalName || "Album photo" });
      tile.append(img);
      lazyLoad(img, () =>
        loadAuthed(item.thumbUrl).then((u) => {
          if (u) img.src = u;
        }),
      );
    }
    if (item.mediaType === "video") {
      tile.append(
        el("span", { class: "play", html: '<svg viewBox="0 0 24 24"><path d="m9 6.5 9 5.5-9 5.5Z"/></svg>' }),
      );
    }
    if (item.uploaderName) tile.append(el("span", { class: "who", text: item.uploaderName }));
    const check = el("span", { class: "check" });
    tile.append(check);
    if (selectMode && selected.has(item.id)) tile.classList.add("selected");
    tile.addEventListener("click", () => {
      if (selectMode) {
        if (selected.has(item.id)) {
          selected.delete(item.id);
          tile.classList.remove("selected");
        } else {
          selected.add(item.id);
          tile.classList.add("selected");
        }
        renderAlbum.repaint?.();
      } else {
        openViewer(index);
      }
    });
    grid.append(tile);
  });
  loadVisible();
}

window.addEventListener("scroll", loadVisible, { passive: true });

/* ---------- full-screen viewer with prev/next + download ---------- */

let viewerDialog = null;
let viewerIndex = 0;

async function openViewer(index) {
  viewerIndex = index;
  if (!viewerDialog) {
    viewerDialog = el("dialog", { class: "viewer" });
    viewerDialog.addEventListener("close", () => {
      viewerDialog.querySelector(".stage")?.replaceChildren();
    });
    viewerDialog.addEventListener("click", (e) => {
      if (e.target === viewerDialog) viewerDialog.close();
    });
    document.body.append(viewerDialog);
    window.addEventListener("keydown", (e) => {
      if (!viewerDialog.open) return;
      if (e.key === "ArrowLeft") stepViewer(-1);
      if (e.key === "ArrowRight") stepViewer(1);
    });
  }
  const stage = el("div", { class: "stage" });
  const bar = el(
    "div",
    { class: "viewerBar" },
    iconBtn("close", () => viewerDialog.close()),
    el("span", { class: "spacer" }),
    iconBtn("download", () => downloadOne(items[viewerIndex])),
  );
  viewerDialog.replaceChildren(
    bar,
    el("button", { class: "nav prev", html: chevron("left"), onclick: () => stepViewer(-1) }),
    stage,
    el("button", { class: "nav next", html: chevron("right"), onclick: () => stepViewer(1) }),
  );
  if (!viewerDialog.open) viewerDialog.showModal();
  await paintStage(stage);
}

async function paintStage(stage) {
  const item = items[viewerIndex];
  stage.replaceChildren(el("div", { class: "spinner" }));
  // Videos stream the 720p proxy when available; downloads keep the original.
  const url = await loadAuthed(item.previewUrl || item.fileUrl);
  if (!viewerDialog.open || items[viewerIndex]?.id !== item.id) return;
  const media =
    item.mediaType === "video"
      ? el("video", { src: url || "", controls: "", autoplay: "", playsinline: "", class: "fade" })
      : el("img", { src: url || "", alt: item.originalName || "", class: "fade" });
  if (!url) {
    stage.replaceChildren(el("div", { class: "empty", text: "Preview unavailable." }));
    return;
  }
  stage.replaceChildren(media);
  requestAnimationFrame(() => media.classList.add("in"));
}

function stepViewer(delta) {
  const next = viewerIndex + delta;
  if (next < 0 || next >= items.length) return;
  viewerIndex = next;
  paintStage(viewerDialog.querySelector(".stage"));
}

/* ---------- bulk upload (concurrency-limited, foreground) ---------- */

async function uploadFiles(files, status, bar) {
  const list = files.filter((f) => f.size > 0);
  if (!list.length) return;
  let done = 0;
  let failed = 0;
  const total = list.length;
  let index = 0;
  status.textContent = `Uploading 0/${total}…`;
  bar.style.transform = "scaleX(0)";

  async function worker() {
    while (index < list.length) {
      const file = list[index++];
      const ok = await uploadOne(file);
      if (!ok) failed += 1;
      done += 1;
      status.textContent = `Uploading ${done}/${total}…` + (failed ? ` (${failed} failed)` : "");
      bar.style.transform = `scaleX(${done / total})`;
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, total) }, worker));
  status.textContent = failed ? `Done — ${total - failed} added, ${failed} failed.` : `Added ${total}.`;
  if (renderAlbum.reload) await renderAlbum.reload();
}

async function uploadOne(file, retries = 1) {
  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/share/items", {
      method: "POST",
      headers: { "X-Album-Token": token },
      body: form,
    });
    if (res.ok) return true;
    if (res.status === 413 || res.status === 415) return false; // no point retrying
    if (retries > 0) return uploadOne(file, retries - 1);
    return false;
  } catch {
    if (retries > 0) return uploadOne(file, retries - 1);
    return false;
  }
}

/* ---------- helpers ---------- */

async function loadAuthed(url) {
  try {
    const res = await fetch(url, { headers: { "X-Album-Token": token } });
    if (!res.ok) return null;
    const objectUrl = URL.createObjectURL(await res.blob());
    objectUrls.add(objectUrl);
    return objectUrl;
  } catch {
    return null;
  }
}

function releaseUrls() {
  for (const u of objectUrls) URL.revokeObjectURL(u);
  objectUrls.clear();
}

function textBtn(label, onClick, disabled) {
  const b = el("button", { class: "linkBtn", text: label });
  if (disabled) b.disabled = true;
  b.addEventListener("click", onClick);
  return b;
}

function iconBtn(kind, onClick) {
  const paths = {
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    download: '<path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/>',
  };
  const b = el("button", {
    class: "iconBtn",
    html: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[kind]}</svg>`,
  });
  b.addEventListener("click", onClick);
  return b;
}

function chevron(dir) {
  const d = dir === "left" ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6";
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
}

async function downloadSelected(status) {
  await downloadItems(
    items.filter((i) => selected.has(i.id)),
    status,
  );
}

async function downloadItems(list, status) {
  if (!list.length) return;
  let done = 0;
  for (const item of list) {
    status.textContent = `Downloading ${done + 1}/${list.length}…`;
    await downloadOne(item);
    done += 1;
    await new Promise((r) => setTimeout(r, 250)); // browsers throttle rapid downloads
  }
  status.textContent = `Downloaded ${done}.`;
  setTimeout(() => {
    if (status.textContent.startsWith("Downloaded")) status.textContent = "";
  }, 3000);
}

async function downloadOne(item) {
  try {
    const res = await fetch(item.fileUrl, { headers: { "X-Album-Token": token } });
    if (!res.ok) return;
    const url = URL.createObjectURL(await res.blob());
    const a = el("a", { href: url, download: item.originalName || "photo" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch {}
}

// Best-effort human-readable device label, e.g. "Samsung SM-S916B · Android".
async function describeDevice() {
  try {
    const uad = navigator.userAgentData;
    if (uad?.getHighEntropyValues) {
      const hi = await uad.getHighEntropyValues(["model", "platform", "platformVersion"]);
      const parts = [hi.model, hi.platform && `${hi.platform} ${hi.platformVersion || ""}`.trim()].filter(Boolean);
      if (parts.length) return parts.join(" · ").slice(0, 120);
    }
  } catch {}
  return (navigator.userAgent || "Unknown device").slice(0, 120);
}
