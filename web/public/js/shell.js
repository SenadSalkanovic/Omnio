// App shell: language/theme, login + device enrollment, view routing
// (showLogin/showGallery), the storage meter and the shared status line.
import { initAppearance, refreshAppearanceTexts } from "./appearance.js";
import { t, setLang, currentLang, languages } from "../i18n.js";
import {
  state,
  MEDIA_VIEWS,
  DEVICE_EXEMPT_PREFIX,
  api,
  apiFetch,
  formatBytes,
  clearObjectUrls,
  webDeviceInfo,
} from "./core.js";
import {
  loginPanel,
  galleryPanel,
  drivePanel,
  albumsPanel,
  topbar,
  loginForm,
  loginError,
  serverUrl,
  username,
  password,
  newPasswordField,
  confirmNewPasswordField,
  newPassword,
  confirmNewPassword,
  pageTitle,
  pageSubtitle,
  storageBar,
  storageText,
  search,
  searchWrap,
  themeToggle,
  uploadStatus,
  uploadButton,
  requestDeviceButton,
  signInButton,
  deviceStatusText,
  refreshButton,
  logoutButton,
  timeline,
} from "./dom.js";
import { loadMedia, renderGrid, scheduleSearch } from "./gallery.js";
import { syncPersonCard } from "./people.js";
import { loadDrive, renderDrive, clearDrivePreviews } from "./drive.js";
import { loadAlbums } from "./albums.js";
import { clearSelection, toggleSelectionMode } from "./selection.js";
import { loadTemporaryShares } from "./temporary-shares.js";
import { buildTimeline } from "./timeline.js";

let deviceStatusTimer = null;
let devicePollCount = 0;

/* ---------- language + theme ---------- */

export function initLanguage() {
  document.documentElement.lang = currentLang();
  document.querySelectorAll(".langSelect").forEach((select) => {
    for (const [tag, label] of languages) {
      const option = document.createElement("option");
      option.value = tag;
      option.textContent = label;
      select.append(option);
    }
    select.value = currentLang();
    select.addEventListener("change", () => {
      setLang(select.value);
      document.querySelectorAll(".langSelect").forEach((other) => (other.value = currentLang()));
      refreshTexts();
    });
  });
  applyStaticTexts();
}

function applyStaticTexts() {
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
    el.setAttribute("aria-label", t(el.dataset.i18nTitle));
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
}

function refreshTexts() {
  applyStaticTexts();
  refreshAppearanceTexts();
  setDeviceStatus(state.deviceStatus);
  if (state.token) {
    showGallery();
    updateStorage(state.usage);
    if (state.view === "drive") renderDrive();
    else if (MEDIA_VIEWS.has(state.view)) renderGrid();
  } else {
    showLogin();
  }
}

export function initTheme() {
  initAppearance();
}

themeToggle.addEventListener("click", () => {
  window.galleryAppearance.set("galleryTheme", document.documentElement.dataset.theme === "light" ? "dark" : "light");
});

/* ---------- device enrollment + login ---------- */

export async function refreshDeviceStatus() {
  clearTimeout(deviceStatusTimer);
  try {
    const response = await fetch(`${state.apiBase}${DEVICE_EXEMPT_PREFIX}/status`, {
      headers: { "X-Device-Id": state.deviceId },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "Device status check failed.");
    setDeviceStatus(body.status === "approved" ? "approved" : body.status === "pending" ? "pending" : "unknown");
  } catch {
    setDeviceStatus("unreachable");
  }
  if (state.deviceStatus === "pending") {
    scheduleDeviceStatusPoll(20000);
  }
}

function scheduleDeviceStatusPoll(delayMs) {
  clearTimeout(deviceStatusTimer);
  if (devicePollCount >= 45 || loginPanel.classList.contains("hidden")) return;
  devicePollCount += 1;
  deviceStatusTimer = setTimeout(() => refreshDeviceStatus(), delayMs);
}

function setDeviceStatus(status) {
  state.deviceStatus = status;
  const approved = status === "approved";
  if (signInButton) signInButton.disabled = !approved;
  if (!deviceStatusText) return;
  deviceStatusText.textContent = approved
    ? t("device_approved")
    : status === "pending"
      ? t("device_pending")
      : status === "unreachable"
        ? t("device_unreachable")
        : status === "checking"
          ? t("device_checking")
          : t("device_not_approved");
  deviceStatusText.classList.toggle("ok", approved);
  if (!approved && status !== "checking") document.querySelector("#connectionDetails").open = true;
}

serverUrl.addEventListener("change", async () => {
  state.apiBase = serverUrl.value.trim().replace(/\/$/, "") || location.origin;
  await refreshDeviceStatus();
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginError.textContent = "";
  state.apiBase = serverUrl.value.trim().replace(/\/$/, "") || location.origin;
  const changingPassword = !newPasswordField.classList.contains("hidden");
  if (changingPassword && newPassword.value !== confirmNewPassword.value) {
    loginError.textContent = t("passwords_no_match");
    return;
  }
  if (
    changingPassword &&
    (newPassword.value.length < 8 ||
      new TextEncoder().encode(newPassword.value).length > 72 ||
      newPassword.value === password.value)
  ) {
    loginError.textContent = t("private_password_invalid");
    return;
  }
  try {
    const response = await apiFetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Device-Id": state.deviceId },
      body: JSON.stringify({
        username: username.value.trim(),
        password: password.value,
        ...(changingPassword ? { newPassword: newPassword.value } : {}),
      }),
    });
    const body = await response.json();
    if (body.passwordChangeRequired) {
      newPasswordField.classList.remove("hidden");
      confirmNewPasswordField.classList.remove("hidden");
      loginError.textContent = response.status === 409 ? t("password_change_required") : body.error;
      newPassword.focus();
      return;
    }
    if (!response.ok) throw new Error(body.error || t("err_login_failed"));
    state.token = body.token;
    state.user = body.user;
    newPassword.value = "";
    confirmNewPassword.value = "";
    newPasswordField.classList.add("hidden");
    confirmNewPasswordField.classList.add("hidden");
    localStorage.setItem("galleryApiBase", state.apiBase);
    await loadMedia();
  } catch (error) {
    loginError.textContent = error.message;
  }
});

/* ---------- desktop single sign-on ---------- */

// The desktop app already holds a long-lived token for this device and this
// user, so making them type the password again in its gallery window is a
// second sign-in for one machine. It hands the token to the page as a global
// (desktop/src-tauri/src/lib.rs), never through localStorage: a global dies
// with the window, which is the same reason app.js clears the legacy
// galleryToken key. In a browser the global is simply absent and nothing here
// happens.
export async function adoptDesktopSession() {
  const token = window.__salkoDesktopSession?.token;
  // The device gate runs before any other call, so an unapproved device has to
  // go through the normal screen regardless of the token it holds.
  if (!token || state.token || state.deviceStatus !== "approved") return;
  state.token = token;
  try {
    const body = await api("/api/me");
    state.user = body.user;
    await loadMedia();
  } catch {
    // Expired, revoked, or a token for a different server: fall back to the
    // form rather than leaving a window that looks signed in and does nothing.
    state.token = "";
    state.user = null;
    showLogin();
  }
}

requestDeviceButton.addEventListener("click", async () => {
  loginError.textContent = "";
  state.apiBase = serverUrl.value.trim().replace(/\/$/, "") || location.origin;
  const label = `Web - ${username.value.trim() || state.deviceId.slice(0, 8)}`;
  try {
    const response = await apiFetch("/api/device-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Device-Id": state.deviceId },
      body: JSON.stringify({ label, ...webDeviceInfo() }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || t("err_device_request"));
    localStorage.setItem("galleryApiBase", state.apiBase);
    setDeviceStatus(body.status === "approved" ? "approved" : "pending");
    if (state.deviceStatus === "pending") {
      loginError.textContent = t("request_sent");
      scheduleDeviceStatusPoll(5000);
    } else {
      loginError.textContent = t("device_ok_sign_in");
    }
  } catch (error) {
    loginError.textContent = error.message;
  }
});

/* ---------- view routing ---------- */

document.querySelectorAll(".nav").forEach((button) => {
  button.addEventListener("click", async () => {
    if (!state.token) return;
    clearSelection();
    clearDrivePreviews();
    state.view = button.dataset.view;
    closeMoreNavigation();
    document.querySelectorAll(".nav").forEach((nav) => nav.classList.toggle("active", nav === button));
    if (state.view === "links") {
      showGallery();
      await loadTemporaryShares(document.querySelector("#linksBody"));
    } else if (state.view === "settings") {
      showGallery();
    } else if (state.view === "drive") {
      await loadDrive();
      showGallery();
    } else if (state.view === "albums") {
      showGallery();
      await loadAlbums();
    } else {
      if (!state.items.length) await loadMedia();
      showGallery();
      renderGrid();
    }
  });
});

refreshButton.addEventListener("click", () => {
  if (state.view === "drive") {
    loadDrive();
  } else if (MEDIA_VIEWS.has(state.view)) {
    loadMedia();
  } else if (state.view === "albums") {
    loadAlbums();
  }
});

logoutButton.addEventListener("click", logout);


search.addEventListener("input", () => {
  // Drive search stays a local filename filter — Drive holds documents, not
  // photos, and there is nothing in them to recognise.
  if (state.view === "drive") renderDrive();
  else scheduleSearch();
});

export function showLogin() {
  document.body.classList.remove("authed");
  topbar.classList.add("hidden");
  loginPanel.classList.remove("hidden");
  galleryPanel.classList.add("hidden");
  drivePanel.classList.add("hidden");
  albumsPanel.classList.add("hidden");
  document.querySelector("#settingsPanel").classList.add("hidden");
  document.querySelector("#linksPanel").classList.add("hidden");
  document.querySelector("#galleryFilters").classList.add("hidden");
  closeMoreNavigation();
  searchWrap.classList.add("hidden");
  uploadButton.classList.add("hidden");
  refreshButton.classList.add("hidden");
  logoutButton.classList.add("hidden");
  pageTitle.textContent = t("nav_photos");
  pageSubtitle.textContent = t("subtitle_sign_in");
  if (!state.usage) storageText.textContent = t("not_signed_in");
  timeline.classList.add("hidden");
}

export function showGallery() {
  document.body.classList.add("authed");
  topbar.classList.remove("hidden");
  loginPanel.classList.add("hidden");
  galleryPanel.classList.toggle("hidden", !MEDIA_VIEWS.has(state.view));
  drivePanel.classList.toggle("hidden", state.view !== "drive");
  albumsPanel.classList.toggle("hidden", state.view !== "albums");
  document.querySelector("#settingsPanel").classList.toggle("hidden", state.view !== "settings");
  searchWrap.classList.remove("hidden");
  uploadButton.classList.toggle("hidden", !MEDIA_VIEWS.has(state.view));
  refreshButton.classList.remove("hidden");
  logoutButton.classList.remove("hidden");
  pageTitle.textContent = titleForView();
  pageSubtitle.textContent = subtitleForView();
  search.disabled = ["albums", "settings", "links"].includes(state.view);
  document.querySelector("#linksPanel").classList.toggle("hidden", state.view !== "links");
  document.querySelector("#galleryFilters").classList.toggle("hidden", !MEDIA_VIEWS.has(state.view));
  document.querySelector("#photoActions").classList.toggle("hidden", !MEDIA_VIEWS.has(state.view));
  document.querySelector("#driveActions").classList.toggle("hidden", state.view !== "drive");
  document.querySelector("#albumActions").classList.toggle("hidden", state.view !== "albums");
  document.querySelector("#headerLocation").textContent = titleForView();
  const name = state.user?.username || "";
  const initials = Array.from(name).slice(0, 2).join("").toLocaleUpperCase();
  document.querySelector("#accountButton").textContent = initials;
  document.querySelector("#accountAvatar").textContent = initials;
  document.querySelector("#accountName").textContent = name;
  document.querySelector("#accountServer").textContent = state.apiBase;
  document.querySelector("#accountDevice").textContent = state.deviceId;
  document.querySelector("#accountStorage").textContent = storageText.textContent;
  document.querySelectorAll("[data-filter]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.filter === state.view)));
  document.querySelectorAll(".nav").forEach(nav => {
    if (nav.dataset.view === state.view) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  });
  search.placeholder =
    state.view === "drive"
      ? t("search_drive")
      : state.view === "favorites"
        ? t("search_favorites")
        : state.view === "videos"
          ? t("search_videos")
          : t("search_photos");
  search.setAttribute("aria-label", search.placeholder);
  syncPersonCard();
  buildTimeline();
}

export function logout() {
  clearDrivePreviews();
  // Best-effort: drop the server-side media cookie with the session.
  apiFetch("/api/auth/logout", { method: "POST", headers: { "X-Device-Id": state.deviceId } }).catch(() => {});
  // Signing out deliberately must not be undone by the desktop session that is
  // still sitting on the page.
  delete window.__salkoDesktopSession;
  state.token = "";
  state.user = null;
  state.items = [];
  state.visible = [];
  state.mediaCursor = null;
  state.searchResults = null;
  state.view = "photos";
  clearSelection();
  state.driveParentId = null;
  document.querySelectorAll(".nav").forEach((nav) => nav.classList.toggle("active", nav.dataset.view === "photos"));
  clearObjectUrls();
  showLogin();
}

function titleForView() {
  if (state.view === "links") return t("temp_mine");
  if (state.view === "settings") return t("settings");
  if (state.view === "drive") return t("nav_drive");
  if (state.view === "albums") return t("nav_albums");
  if (state.view === "favorites") return t("nav_favorites");
  if (state.view === "videos") return t("nav_videos");
  return t("nav_photos");
}

export function subtitleForView() {
  if (!state.user) return t("subtitle_sign_in");
  if (state.view === "links") return t("sharing_link_hint");
  if (state.view === "settings") return t("appearance_local");
  if (state.view === "albums") return t("subtitle_albums", { n: (state.albums || []).length });
  if (state.view === "drive") return t("subtitle_drive", { n: state.driveItems.length });
  if (state.view === "favorites")
    return t("subtitle_favorites", { n: state.items.filter((item) => item.favorite).length });
  if (state.view === "videos")
    return t("subtitle_videos", { n: state.items.filter((item) => item.mediaType === "video").length });
  return t("photos_description");
}

/* ---------- storage meter + status line ---------- */

export function updateStorage(usage) {
  if (!usage) return;
  state.usage = usage;
  const used = Number(usage.usedBytes || 0);
  const quota = Number(usage.quotaBytes || 0);
  const pct = quota ? Math.min(100, (used / quota) * 100) : 0;
  storageBar.style.transform = `scaleX(${pct / 100})`;
  storageText.textContent = t("storage_of_used", { used: formatBytes(used), quota: formatBytes(quota) });
  document.querySelector("#accountStorage").textContent = storageText.textContent;
}

let uploadStatusClearTimer = null;

export function setUploadStatus(text, fraction = 0) {
  uploadStatus.textContent = text;
  uploadStatus.style.setProperty("--p", `${Math.round(fraction * 100)}%`);
}

export function clearUploadStatusSoon() {
  clearTimeout(uploadStatusClearTimer);
  uploadStatusClearTimer = setTimeout(() => setUploadStatus(""), 4000);
}

// Cancels a scheduled auto-clear so a new long-running status is not wiped.
export function holdUploadStatus() {
  clearTimeout(uploadStatusClearTimer);
}

// Navigation shares one set of controls at every width.
function closeMoreNavigation() {
  document.body.classList.remove("moreNavigationOpen");
  document.querySelector("#mobileMoreButton").setAttribute("aria-expanded", "false");
}
document.querySelector("#mobileMoreButton").addEventListener("click", () => {
  const open = document.body.classList.toggle("moreNavigationOpen");
  document.querySelector("#mobileMoreButton").setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", event => {
  if (!event.target.closest(".sidebar")) closeMoreNavigation();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeMoreNavigation();
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest("input, textarea, select, [contenteditable], dialog") && state.token && !search.disabled) {
    event.preventDefault(); search.focus();
  }
});
function showSettingsTab(name) {
  document.querySelectorAll("[data-setting]").forEach(button => {
    if (button.dataset.setting === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  document.querySelectorAll("[data-setting-panel]").forEach(panel => panel.hidden = panel.dataset.settingPanel !== name);
}
document.querySelectorAll("[data-setting]").forEach(button => button.addEventListener("click", () => showSettingsTab(button.dataset.setting)));
document.querySelector("#accountButton").addEventListener("click", () => {
  document.querySelector('.nav[data-view="settings"]').click();
  showSettingsTab("account");
});
document.querySelectorAll("[data-filter], [data-open-view]").forEach(button => button.addEventListener("click", () => {
  document.querySelector(`.nav[data-view="${button.dataset.filter || button.dataset.openView}"]`).click();
}));
document.querySelector("#selectPhotos").addEventListener("click", toggleSelectionMode);

document.querySelector("#mobileRefreshButton").addEventListener("click", () => { refreshButton.click(); closeMoreNavigation(); });
