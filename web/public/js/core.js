// Shared state + API plumbing. No DOM access here — every UI module imports
// from this file, never the other way around.
import { t, currentLang } from "../i18n.js";
import { lazyLoad } from "./lazy.js";

export const state = {
  apiBase: localStorage.getItem("galleryApiBase") || location.origin,
  token: "",
  deviceId: getOrCreateDeviceId(),
  deviceStatus: "checking",
  user: null,
  items: [],
  driveItems: [],
  drivePath: [],
  driveParentId: null,
  usage: null,
  view: "photos",
  selected: null,
  selectedType: "photo",
  visible: [],
  selection: new Set(),
  mediaCursor: null,
  // The shape of the library: [{ day: "2016-03-24", count: 12 }, ...], newest
  // first, straight from /api/media/timeline. The photos view lays out every one
  // of these days before it has fetched a single item.
  days: [],
  // day key -> the items fetched for it so far.
  dayItems: new Map(),
  // Server-side search hits for the current query, or null when the query is
  // empty or its results have not arrived yet.
  searchResults: null,
};

export const MEDIA_VIEWS = new Set(["photos", "favorites", "videos"]);
export const DEVICE_EXEMPT_PREFIX = "/api/device-requests";

// Every authorized blob: URL lives here so a view switch can revoke them all.
export const imageObjectUrls = new Set();

function getOrCreateDeviceId() {
  const existing = localStorage.getItem("galleryDeviceId");
  if (existing) return existing;
  // The Android host also serves the web app over plain HTTP in development mode.
  const next = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  localStorage.setItem("galleryDeviceId", next);
  return next;
}

export async function apiFetch(path, options = {}) {
  if (state.deviceStatus !== "approved" && !path.startsWith(DEVICE_EXEMPT_PREFIX)) {
    throw new Error(t("err_not_approved"));
  }
  return fetch(`${state.apiBase}${path}`, options);
}

export async function api(path, options = {}) {
  const response = await apiFetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(),
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || t("err_request_failed"));
  return body;
}

export function authHeaders() {
  return {
    ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
    "X-Device-Id": state.deviceId,
  };
}

// Same-origin media GETs authenticate via the HttpOnly media cookie, so a
// plain URL works as src/href and the browser HTTP cache holds the bytes
// (the server marks them immutable). Returns null for cross-origin bases,
// where cookies don't travel and the blob fallback below takes over.
export function mediaSrc(url) {
  return state.apiBase === location.origin ? `${state.apiBase}${url}` : null;
}

export async function loadAuthorizedUrl(url, { signal } = {}) {
  const direct = mediaSrc(url);
  if (direct) return direct;
  const response = await apiFetch(url, { headers: authHeaders(), signal });
  if (!response.ok) return null;
  const objectUrl = URL.createObjectURL(await response.blob());
  imageObjectUrls.add(objectUrl);
  return objectUrl;
}

export async function loadAuthorizedImage(img, url, onLoaded) {
  const objectUrl = await loadAuthorizedUrl(url);
  if (!objectUrl) return;
  img.src = objectUrl;
  onLoaded?.(objectUrl);
}

// Grid and strip thumbnails: fetched once the tile is near the viewport.
export function lazyImage(img, url, onLoaded) {
  lazyLoad(img, () => loadAuthorizedImage(img, url, onLoaded));
}

export {
  loadVisible as loadVisibleThumbs,
  resetLazy as resetLazyImages,
  cancelLazy as cancelLazyImage,
} from "./lazy.js";

// Blob downloads: the anchor must be in the document when it is clicked, and
// the URL has to outlive the click — revoking in the same tick kills the
// download before the browser has read a byte.
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function clearObjectUrls() {
  for (const url of imageObjectUrls) {
    URL.revokeObjectURL(url);
  }
  imageObjectUrls.clear();
}

export function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char],
  );
}

export function formatBytes(value) {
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

// The heading over a day of photos. The year is only spelled out when it is not
// this one — "Sat, 24 Mar" this year, "Thu, 24 Mar 2016" for anything older.
export function dateLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t("unknown_date");
  const options = { weekday: "short", month: "short", day: "numeric" };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
  return date.toLocaleDateString(currentLang(), options);
}

export function groupByDate(items) {
  const map = new Map();
  for (const item of items) {
    const label = dateLabel(item.takenAt || item.uploadedAt);
    if (!map.has(label)) map.set(label, []);
    map.get(label).push(item);
  }
  return map;
}

export function webDeviceInfo() {
  const userAgentData = navigator.userAgentData;
  const platform = userAgentData?.platform || navigator.platform || "Web";
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  return {
    deviceName: `Web browser on ${platform}`,
    platform,
    userAgent: navigator.userAgent || "",
    locale: navigator.language || "",
    timeZone,
    screenSize: `${screen.width}x${screen.height}`,
  };
}
