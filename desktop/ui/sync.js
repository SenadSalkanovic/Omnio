// Sync pane. Every change to the engine is broadcast on "sync://state", so this
// file has exactly one render path and keeps no copy of the truth: commands are
// fired and forgotten, and the event that follows repaints.
//
// window.__TAURI__ exists because tauri.conf.json sets app.withGlobalTauri —
// that is what keeps this file dependency-free and unbundled.
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const el = (id) => document.getElementById(id);
const serverUrl = el("serverUrl");
const username = el("username");
const password = el("password");
const passwordChangeFields = el("passwordChangeFields");
const newPassword = el("newPassword");
const confirmNewPassword = el("confirmNewPassword");
const accountError = el("accountError");
const deviceStatus = el("deviceStatus");
const folderList = el("folderList");
const pauseButton = el("pause");
const retryButton = el("retry");
const blocked = el("blocked");
const pendingListEl = el("pendingList");
const doneListEl = el("doneList");
const failedListEl = el("failedList");

let deviceTimer = null;

el("nav").addEventListener("click", (event) => {
  const item = event.target.closest(".navItem");
  if (!item) return;
  for (const button of document.querySelectorAll(".navItem")) button.classList.toggle("active", button === item);
  for (const view of document.querySelectorAll(".view")) {
    view.classList.toggle("active", view.dataset.view === item.dataset.view);
  }
});

// theme-boot.js keeps this pane and the gallery appearance in step.

/* ---------- rendering ---------- */

function formatBytes(value) {
  if (!value) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function row(item, meta, bad) {
  const li = document.createElement("li");
  if (bad) li.classList.add("bad");
  const name = document.createElement("div");
  name.className = "name";
  name.textContent = item.name;
  name.title = item.path;
  const line = document.createElement("div");
  line.className = "meta";
  line.textContent = meta;
  li.append(name, line);
  return li;
}

function fill(list, items, describe, bad) {
  list.replaceChildren(...items.map((item) => row(item, describe(item), bad)));
}

// The two account inputs are never written here — Rust only ever echoes back
// what the user typed, and a render fires on every progress tick.
function render(state) {
  el("signOut").classList.toggle("hidden", !state.signedIn);
  el("signIn").textContent = state.signedIn ? "Sign in again" : "Sign in";
  el("uploadedDirName").textContent = state.uploadedDir;

  for (const radio of document.querySelectorAll('input[name="afterUpload"]')) {
    radio.checked = radio.value === state.afterUpload;
  }
  pauseButton.textContent = state.paused ? "Resume" : "Pause";

  // Folders
  folderList.replaceChildren(
    ...state.folders.map((folder) => {
      const li = document.createElement("li");
      const path = document.createElement("span");
      path.className = "path";
      path.textContent = folder;
      const remove = document.createElement("button");
      remove.className = "secondary";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => invoke("remove_folder", { path: folder }));
      li.append(path, remove);
      return li;
    }),
  );
  if (!state.folders.length) {
    const li = document.createElement("li");
    li.textContent = "No folders yet — add one and anything dropped in it uploads itself.";
    folderList.append(li);
  }

  // Blocked banner: one cause, stated plainly, because nothing moves until it is fixed.
  blocked.classList.toggle("hidden", !state.blocked);
  blocked.textContent = state.blocked ? `Sync is stopped: ${state.blocked}` : "";

  // Active transfer
  const active = state.active;
  el("activeWrap").classList.toggle("hidden", !active);
  el("idle").classList.toggle("hidden", Boolean(active) || state.pendingCount > 0 || Boolean(state.blocked));
  if (active) {
    const fraction = active.size ? Math.min(1, active.sent / active.size) : 0;
    el("activeName").textContent = active.name;
    el("activePct").textContent = `${Math.round(fraction * 100)}%`;
    el("activeBar").style.transform = `scaleX(${fraction})`;
    el("activeTarget").textContent =
      `${formatBytes(active.sent)} of ${formatBytes(active.size)} · ` +
      `${active.kind === "other" ? "going to Drive" : `going to ${active.kind === "video" ? "Videos" : "Photos"}`}`;
  }

  el("pendingCount").textContent = String(state.pendingCount);
  el("doneCount").textContent = String(state.doneCount);
  el("failedCount").textContent = String(state.failed.length);
  retryButton.classList.toggle("hidden", !state.failed.length);

  fill(pendingListEl, state.pending, (item) => `${formatBytes(item.size)} · waiting`, false);
  fill(
    doneListEl,
    state.done,
    (item) => (item.error ? item.error : `${formatBytes(item.size)} · ${item.target}`),
    false,
  );
  fill(failedListEl, state.failed, (item) => item.error, true);
}

/* ---------- device enrolment ---------- */

async function refreshDeviceStatus() {
  clearTimeout(deviceTimer);
  if (!serverUrl.value.trim()) {
    deviceStatus.textContent = "Enter your server address to begin.";
    deviceStatus.classList.remove("ok");
    return;
  }
  let status = "unreachable";
  try {
    status = await invoke("device_status");
  } catch {
    status = "unreachable";
  }
  const approved = status === "approved";
  deviceStatus.classList.toggle("ok", approved);
  deviceStatus.textContent = approved
    ? "This device is approved."
    : status === "pending"
      ? "Waiting for approval in the admin panel…"
      : status === "unreachable"
        ? "Cannot reach that server."
        : "This device is not approved yet.";
  // Poll while an approval is outstanding so the pane unlocks on its own.
  if (status === "pending") deviceTimer = setTimeout(refreshDeviceStatus, 15000);
}

/* ---------- actions ---------- */

el("signInForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  accountError.textContent = "";
  const changingPassword = !passwordChangeFields.classList.contains("hidden");
  if (changingPassword && newPassword.value !== confirmNewPassword.value) {
    accountError.textContent = "The new passwords do not match.";
    return;
  }
  if (
    changingPassword &&
    (newPassword.value.length < 8 ||
      new TextEncoder().encode(newPassword.value).length > 72 ||
      newPassword.value === password.value)
  ) {
    accountError.textContent = "Use 8–72 UTF-8 bytes and do not reuse the temporary password.";
    return;
  }
  try {
    await invoke("sign_in", {
      serverUrl: serverUrl.value.trim(),
      username: username.value.trim(),
      password: password.value,
      newPassword: changingPassword ? newPassword.value : "",
    });
    password.value = "";
    newPassword.value = "";
    confirmNewPassword.value = "";
    passwordChangeFields.classList.add("hidden");
    await refreshDeviceStatus();
  } catch (error) {
    if (String(error).includes("PASSWORD_CHANGE_REQUIRED")) {
      passwordChangeFields.classList.remove("hidden");
      accountError.textContent = "Choose a private password that the admin does not know.";
      newPassword.focus();
    } else {
      accountError.textContent = String(error);
    }
  }
});

el("requestDevice").addEventListener("click", async () => {
  accountError.textContent = "";
  try {
    const status = await invoke("request_device", { serverUrl: serverUrl.value.trim() });
    accountError.textContent =
      status === "approved"
        ? "Already approved — you can sign in."
        : "Request sent. Approve this device in the admin panel.";
    await refreshDeviceStatus();
  } catch (error) {
    accountError.textContent = String(error);
  }
});

el("signOut").addEventListener("click", () => invoke("sign_out"));

el("addFolder").addEventListener("click", async () => {
  accountError.textContent = "";
  try {
    await invoke("add_folder");
  } catch (error) {
    accountError.textContent = String(error);
  }
});

pauseButton.addEventListener("click", () => invoke("set_paused", { paused: pauseButton.textContent === "Pause" }));

retryButton.addEventListener("click", () => invoke("retry_failed"));

el("openGallery").addEventListener("click", () => invoke("open_gallery"));

for (const radio of document.querySelectorAll('input[name="afterUpload"]')) {
  radio.addEventListener("change", () => {
    if (radio.checked) invoke("set_after_upload", { mode: radio.value });
  });
}

/* ---------- boot ---------- */

await listen("sync://state", (event) => render(event.payload));
const initial = await invoke("sync_state");
serverUrl.value = initial.serverUrl || "";
username.value = initial.username || "";
render(initial);
await refreshDeviceStatus();
