const state = {
  apiBase:
    document.querySelector("#apiBase").dataset.hostApi ||
    localStorage.getItem("adminApiBase") ||
    "http://127.0.0.1:4000",
  token: "",
  users: [],
  devices: [],
  requests: [],
  securityEvents: [],
  metricsTimer: null,
};

const apiBase = document.querySelector("#apiBase");
const loginPanel = document.querySelector("#loginPanel");
const loginForm = document.querySelector("#loginForm");
const loginError = document.querySelector("#loginError");
const message = document.querySelector("#message");
const users = document.querySelector("#users");
const devices = document.querySelector("#devices");
const deviceRequests = document.querySelector("#deviceRequests");
const securityEvents = document.querySelector("#securityEvents");
const summaryUsers = document.querySelector("#summaryUsers");
const summaryDevices = document.querySelector("#summaryDevices");
const summaryRequests = document.querySelector("#summaryRequests");
const summaryUsed = document.querySelector("#summaryUsed");
const summaryQuota = document.querySelector("#summaryQuota");
const metricTiles = {
  srvCpu: document.querySelector("#srvCpu"),
  srvRam: document.querySelector("#srvRam"),
  srvUptime: document.querySelector("#srvUptime"),
  admCpu: document.querySelector("#admCpu"),
  admRam: document.querySelector("#admRam"),
  admUptime: document.querySelector("#admUptime"),
};
const sidebarUptime = document.querySelector("#sidebarUptime");

document.querySelector("#nav").addEventListener("click", (event) => {
  const item = event.target.closest(".navItem");
  if (!item) return;
  for (const el of document.querySelectorAll(".navItem")) el.classList.toggle("active", el === item);
  for (const view of document.querySelectorAll(".view")) {
    view.classList.toggle("active", view.dataset.view === item.dataset.view);
  }
  setMessage("");
});

localStorage.removeItem("adminToken");
apiBase.value = state.apiBase;

const themeToggle = document.querySelector("#themeToggle");
initTheme();
themeToggle.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  applyTheme(next, true);
});

function initTheme() {
  const stored = localStorage.getItem("adminTheme");
  const system = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  applyTheme(stored === "light" || stored === "dark" ? stored : system, false);
}

function applyTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  if (persist) localStorage.setItem("adminTheme", theme);
  themeToggle.querySelector(".iconMoon").classList.toggle("hidden", theme === "dark");
  themeToggle.querySelector(".iconSun").classList.toggle("hidden", theme !== "dark");
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  state.apiBase = apiBase.value.trim().replace(/\/$/, "");
  loginError.textContent = "";
  try {
    const response = await fetch(`${state.apiBase}/admin-api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: document.querySelector("#adminUsername").value,
        password: document.querySelector("#adminPassword").value,
      }),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || "Login failed.");
    state.token = body.token;
    localStorage.setItem("adminApiBase", state.apiBase);
    await loadAdminData();
  } catch (error) {
    loginError.textContent = error.message;
  }
});

document.querySelector("#logoutButton").addEventListener("click", () => {
  state.token = "";
  showLogin();
});

const keyRoute = "/admin-api/file-encryption/key";
async function loadRecoveryKeyStatus() {
  const { installed } = await api(keyRoute);
  document.querySelector("#generateRecoveryKey").disabled = installed;
  document.querySelector("#exportRecoveryKey").disabled = !installed;
  document.querySelector("#recoveryKeyStatus").textContent = installed
    ? "Recovery key installed."
    : "No recovery key installed.";
}
document.querySelector("#generateRecoveryKey").addEventListener("click", async () => {
  try {
    await api(keyRoute, { method: "POST", body: "{}" });
    await loadRecoveryKeyStatus();
    setMessage("Key generated. Download it and save an offline copy.", true);
  } catch (error) {
    setMessage(error.message);
  }
});
document.querySelector("#exportRecoveryKey").addEventListener("click", async () => {
  try {
    const key = await api(keyRoute + "/export", { text: true });
    const url = URL.createObjectURL(new Blob([key], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "omnio-file-recovery-key.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    setMessage(error.message);
  }
});
document.querySelector("#importRecoveryKey").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 256) throw new Error("Select an Omnio recovery key file.");
    await api(keyRoute, { method: "POST", body: JSON.stringify({ key: await file.text() }) });
    await loadAdminData();
    setMessage("Recovery key restored.", true);
  } catch (error) {
    setMessage(error.message);
  } finally {
    event.target.value = "";
  }
});

function confirmEncryption(mode) {
  if (mode === "secure") return confirm("Have you saved a separate offline copy of the recovery key?");
  if (mode === "username")
    return confirm(
      "Username only hides files during casual browsing. Someone who knows or guesses the username can recover the files. Use this mode?",
    );
  return true;
}

document.querySelector("#createUserForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage("");
  try {
    const fileEncryption = document.querySelector("#newFileEncryption").value;
    if (!confirmEncryption(fileEncryption)) return;
    await api("/admin-api/users", {
      method: "POST",
      body: JSON.stringify({
        username: document.querySelector("#newUsername").value.trim(),
        password: document.querySelector("#newPassword").value,
        quotaBytes: gbToBytes(Number(document.querySelector("#newQuota").value || 5)),
        storageRoot: document.querySelector("#newStorageRoot").value.trim(),
        fileEncryption,
        recoverySaved: fileEncryption === "secure",
      }),
    });
    event.target.reset();
    document.querySelector("#newQuota").value = "5";
    await loadAdminData();
    setMessage("User created. They must replace the temporary password on first sign-in.", true);
  } catch (error) {
    setMessage(error.message);
  }
});

document.querySelector("#createDeviceForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage("");
  try {
    await api("/admin-api/devices", {
      method: "POST",
      body: JSON.stringify({
        label: document.querySelector("#newDeviceLabel").value.trim(),
        id: document.querySelector("#newDeviceId").value.trim(),
      }),
    });
    event.target.reset();
    await loadAdminData();
    setMessage("Device allowed.", true);
  } catch (error) {
    setMessage(error.message);
  }
});

document.querySelector("#refreshSecurityEvents").addEventListener("click", async () => {
  setMessage("");
  try {
    await loadSecurityEvents();
    setMessage("Security events refreshed.", true);
  } catch (error) {
    setMessage(error.message);
  }
});

document.querySelector("#clearSecurityEvents").addEventListener("click", async () => {
  if (!confirm("Clear all recorded security events?")) return;
  setMessage("");
  try {
    await api("/admin-api/security-events", { method: "DELETE" });
    await loadSecurityEvents();
    setMessage("Security events cleared.", true);
  } catch (error) {
    setMessage(error.message);
  }
});

showLogin();

async function loadAdminData() {
  await Promise.all([
    loadUsers(),
    loadRecoveryKeyStatus(),
    loadDevices(),
    loadDeviceRequests(),
    loadSecurityEvents(),
    loadAppUpdate(),
    loadAlbumRequests(),
  ]);
  updateSummary();
  showAdmin();
}

const albumRequests = document.querySelector("#albumRequests");

async function loadAlbumRequests() {
  const body = await api("/admin-api/album-requests");
  const requests = body.requests || [];
  albumRequests.innerHTML = "";
  if (!requests.length) {
    albumRequests.innerHTML = `<tr><td class="emptyCell" colspan="6">No pending album requests.</td></tr>`;
    return;
  }
  for (const request of requests) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(request.name)}${request.deviceInfo ? `<br><span class="muted">${escapeHtml(request.deviceInfo)}</span>` : ""}</td>
      <td>${escapeHtml(request.albumName)}</td>
      <td>${escapeHtml(request.owner)}</td>
      <td>${escapeHtml(new Date(request.createdAt).toLocaleString())}</td>
      <td>${escapeHtml(request.ipAddress || "-")}</td>
      <td><div class="actions"><button class="approve">Approve</button><button class="delete danger">Reject</button></div></td>
    `;
    tr.querySelector(".approve").addEventListener("click", () => decideAlbumRequest(request.id, "approve"));
    tr.querySelector(".delete").addEventListener("click", () => decideAlbumRequest(request.id, "reject"));
    albumRequests.append(tr);
  }
}

async function decideAlbumRequest(id, action) {
  setMessage("");
  try {
    await api(`/admin-api/album-contributors/${id}/${action}`, { method: "POST" });
    await loadAlbumRequests();
    setMessage(action === "approve" ? "Contributor approved." : "Request rejected.", true);
  } catch (error) {
    setMessage(error.message);
  }
}

const appUpdateCurrent = document.querySelector("#appUpdateCurrent");
const appUpdateProgress = document.querySelector("#appUpdateProgress");
const apkDeleteButton = document.querySelector("#apkDelete");

async function loadAppUpdate() {
  const body = await api("/admin-api/app-update");
  const update = body.update;
  if (update) {
    appUpdateCurrent.textContent = `Published version ${update.versionName} (code ${update.versionCode}), ${formatBytes(update.sizeBytes)}, ${new Date(update.uploadedAt).toLocaleString()}`;
  } else {
    appUpdateCurrent.textContent = "No update published yet";
  }
  appUpdateCurrent.classList.toggle("on", Boolean(update));
  apkDeleteButton.classList.toggle("hidden", !update);
}

const apkFileInput = document.querySelector("#apkFile");
const apkFileName = document.querySelector("#apkFileName");
const APK_PLACEHOLDER = apkFileName.textContent;

apkFileInput.addEventListener("change", () => {
  apkFileName.textContent = apkFileInput.files[0]?.name || APK_PLACEHOLDER;
});

document.querySelector("#appUpdateForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage("");
  // Not `required` on the input: it sits at opacity 0 under the drop zone, and
  // the browser cannot anchor a validation bubble to an invisible control.
  const file = apkFileInput.files[0];
  if (!file) {
    setMessage("Choose an APK file first.");
    return;
  }
  const form = new FormData();
  form.append("apk", file);
  form.append("versionCode", document.querySelector("#apkVersionCode").value);
  form.append("versionName", document.querySelector("#apkVersionName").value.trim());
  form.append("notes", document.querySelector("#apkNotes").value.trim());
  try {
    await uploadApk(form, (pct) => {
      appUpdateProgress.textContent = `Uploading… ${pct}%`;
    });
    appUpdateProgress.textContent = "";
    event.target.reset();
    apkFileName.textContent = APK_PLACEHOLDER;
    await loadAppUpdate();
    setMessage("Update published.", true);
  } catch (error) {
    appUpdateProgress.textContent = "";
    setMessage(error.message);
  }
});

apkDeleteButton.addEventListener("click", async () => {
  if (!confirm("Remove the published update?")) return;
  setMessage("");
  try {
    await api("/admin-api/app-update", { method: "DELETE" });
    await loadAppUpdate();
    setMessage("Update removed.", true);
  } catch (error) {
    setMessage(error.message);
  }
});

// Multipart with progress — the shared api() helper forces JSON, which a file
// upload can't use.
function uploadApk(form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${state.apiBase}/admin-api/app-update`);
    xhr.setRequestHeader("Authorization", `Bearer ${state.token}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new Error(body.error || "Upload failed."));
    };
    xhr.onerror = () => reject(new Error("Upload failed."));
    xhr.send(form);
  });
}

let migrationPoll;
async function loadUsers() {
  clearTimeout(migrationPoll);
  const body = await api("/admin-api/users");
  state.users = body.users || [];
  users.innerHTML = "";
  if (!state.users.length) {
    users.innerHTML = `<tr><td class="emptyCell" colspan="7">No users yet.</td></tr>`;
    return;
  }
  for (const user of state.users) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(user.username)}</td>
      <td>${formatBytes(user.usedBytes)}</td>
      <td><input class="quota" type="number" min="1" value="${bytesToGb(user.quotaBytes)}"></td>
      <td><input class="storageRoot pathInput" placeholder="Default storage" value="${escapeHtml(user.storageRoot || "")}"></td>
      <td>
        <select class="fileEncryption" aria-label="File encryption" ${user.migration ? "disabled" : ""}>
          <option value="none">None</option>
          <option value="username">Username only</option>
          <option value="secure">Secure</option>
        </select>
        <button class="convert" type="button" ${user.migration?.pending ? "disabled" : ""}>${user.migration ? "Retry" : "Apply"}</button>
        ${user.migration && !user.migration.pending && user.migration.phase === "copying" ? '<button class="cancelConversion" type="button">Cancel</button>' : ""}
        <div role="status">${escapeHtml(user.migration?.error || (user.migration?.pending ? "Converting and verifying files…" : user.encryptionLocked ? "Locked. Restore the recovery key." : ""))}</div>
      </td>
      <td><input class="password" type="password" minlength="8" autocomplete="new-password" placeholder="Leave unchanged"></td>
      <td>
        <div class="actions">
          <button class="save">Save</button>
          <button class="delete danger">Delete</button>
        </div>
      </td>
    `;
    const modeSelect = tr.querySelector(".fileEncryption");
    modeSelect.value = user.migration?.target || user.fileEncryption || "none";
    const conversionPath = `/admin-api/users/${user.id}/file-encryption`;
    tr.querySelector(".convert").addEventListener("click", async () => {
      const mode = modeSelect.value;
      if (!user.migration && mode === user.fileEncryption) return;
      if (!confirm("Have you verified a separate backup of this library and kept it for recovery?")) return;
      if (!confirmEncryption(mode)) return;
      try {
        await api(conversionPath, {
          method: "POST",
          body: JSON.stringify({ mode, backupVerified: true, recoverySaved: mode === "secure" }),
        });
        await loadUsers();
      } catch (error) {
        setMessage(error.message);
      }
    });
    tr.querySelector(".cancelConversion")?.addEventListener("click", async () => {
      try {
        await api(conversionPath, { method: "DELETE" });
        await loadUsers();
      } catch (error) {
        setMessage(error.message);
      }
    });
    tr.querySelector(".save").addEventListener("click", async () => {
      const password = tr.querySelector(".password").value;
      if (password && password.length < 8) {
        setMessage("Temporary password must contain at least 8 characters.");
        return;
      }
      if (password && new TextEncoder().encode(password).length > 72) {
        setMessage("Temporary password must not exceed 72 UTF-8 bytes.");
        return;
      }
      const quotaGb = Number(tr.querySelector(".quota").value);
      const payload = {
        quotaBytes: gbToBytes(quotaGb),
        storageRoot: tr.querySelector(".storageRoot").value.trim(),
      };
      if (password) payload.password = password;
      await api(`/admin-api/users/${user.id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      await loadAdminData();
      setMessage(password ? "Temporary password set; the user must replace it." : "User saved.", true);
    });
    tr.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`Delete user ${user.username}?`)) return;
      await api(`/admin-api/users/${user.id}`, { method: "DELETE" });
      await loadAdminData();
      setMessage("User deleted.", true);
    });
    users.append(tr);
  }
  if (state.users.some((user) => user.migration?.pending)) {
    migrationPoll = setTimeout(() => {
      if (state.token) void loadUsers().catch((error) => setMessage(error.message));
    }, 2500);
  }
}

async function loadDevices() {
  const body = await api("/admin-api/devices");
  state.devices = body.devices || [];
  devices.innerHTML = "";
  if (!state.devices.length) {
    devices.innerHTML = `<tr><td class="emptyCell" colspan="4">No allowed devices yet.</td></tr>`;
    return;
  }
  for (const device of state.devices) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(device.label)}</td>
      <td><code>${escapeHtml(device.id)}</code></td>
      <td>${escapeHtml(new Date(device.createdAt).toLocaleString())}</td>
      <td><div class="actions"><button class="delete danger">Remove</button></div></td>
    `;
    tr.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`Remove device ${device.label}?`)) return;
      await api(`/admin-api/devices/${encodeURIComponent(device.id)}`, { method: "DELETE" });
      await loadAdminData();
      setMessage("Device removed.", true);
    });
    devices.append(tr);
  }
}

async function loadDeviceRequests() {
  const body = await api("/admin-api/device-requests");
  state.requests = body.requests || [];
  deviceRequests.innerHTML = "";
  if (!state.requests.length) {
    deviceRequests.innerHTML = `<tr><td class="emptyCell" colspan="5">No pending device requests.</td></tr>`;
    return;
  }
  for (const request of state.requests) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(request.label)}</td>
      <td><code>${escapeHtml(request.id)}</code></td>
      <td>${deviceInfoHtml(request)}</td>
      <td>${escapeHtml(new Date(request.lastSeenAt).toLocaleString())}</td>
      <td>
        <div class="actions">
          <button class="approve">Approve</button>
          <button class="delete danger">Reject</button>
        </div>
      </td>
    `;
    tr.querySelector(".approve").addEventListener("click", async () => {
      await api(`/admin-api/device-requests/${encodeURIComponent(request.id)}/approve`, {
        method: "POST",
        body: JSON.stringify({ label: request.label }),
      });
      await loadAdminData();
      setMessage("Device approved.", true);
    });
    tr.querySelector(".delete").addEventListener("click", async () => {
      if (!confirm(`Reject device ${request.label}?`)) return;
      await api(`/admin-api/device-requests/${encodeURIComponent(request.id)}`, { method: "DELETE" });
      await loadAdminData();
      setMessage("Device request rejected.", true);
    });
    deviceRequests.append(tr);
  }
}

async function loadSecurityEvents() {
  const body = await api("/admin-api/security-events");
  state.securityEvents = body.events || [];
  securityEvents.innerHTML = "";
  if (!state.securityEvents.length) {
    securityEvents.innerHTML = `<tr><td class="emptyCell" colspan="7">No security events recorded.</td></tr>`;
    return;
  }
  for (const event of state.securityEvents) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(new Date(event.lastSeenAt).toLocaleString())}</td>
      <td><code>${escapeHtml(event.kind)}</code></td>
      <td>${ipCellHtml(event.ipAddress)}</td>
      <td><code>${escapeHtml(event.deviceId || "-")}</code></td>
      <td class="wrapCell">${escapeHtml(event.userAgent || "-")}</td>
      <td class="wrapCell">${escapeHtml([event.detail, event.path].filter(Boolean).join(" "))}</td>
      <td>${escapeHtml(String(event.attemptCount))}</td>
    `;
    securityEvents.append(tr);
  }
}

function ipCellHtml(value) {
  const ip = String(value || "").trim();
  if (!ip) return "-";
  const clean = ip.replace(/^::ffff:/, "");
  const safe = escapeHtml(clean);
  if (!/^[0-9a-fA-F.:]{3,45}$/.test(clean) || clean === "127.0.0.1" || clean === "::1") {
    return safe;
  }
  return `${safe} <a href="https://ipinfo.io/${encodeURIComponent(clean)}" target="_blank" rel="noopener noreferrer">lookup</a>`;
}

async function api(path, options = {}) {
  const response = await fetch(`${state.apiBase}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${state.token}`,
      ...(options.headers || {}),
    },
  });
  if (response.ok && options.text) return response.text();
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Request failed.");
  return body;
}

function showLogin() {
  document.body.classList.remove("authed");
  loginPanel.classList.remove("hidden");
  document.querySelector("#logoutButton").classList.add("hidden");
  stopMetrics();
}

function showAdmin() {
  document.body.classList.add("authed");
  loginPanel.classList.add("hidden");
  document.querySelector("#logoutButton").classList.remove("hidden");
  startMetrics();
}

function startMetrics() {
  if (state.metricsTimer) return;
  pollMetrics();
  state.metricsTimer = setInterval(pollMetrics, 1000);
}

function stopMetrics() {
  if (state.metricsTimer) clearInterval(state.metricsTimer);
  state.metricsTimer = null;
  for (const tile of Object.values(metricTiles)) tile.textContent = "—";
  sidebarUptime.textContent = "—";
}

// Each process only measures itself, so the server (:4000) and admin (:4002)
// are polled independently. A transient failure on either shows "—" for that
// side rather than throwing and killing the whole tick.
async function pollMetrics() {
  await Promise.all([
    fillMetrics("srv", () =>
      fetch(`${state.apiBase}/admin-api/metrics`, { headers: { Authorization: `Bearer ${state.token}` } }),
    ),
    fillMetrics("adm", () => fetch("/metrics")),
  ]);
}

async function fillMetrics(prefix, request) {
  try {
    const response = await request();
    if (!response.ok) throw new Error(String(response.status));
    const m = await response.json();
    metricTiles[`${prefix}Cpu`].textContent = `${Number(m.cpuPercent).toFixed(1)}%`;
    metricTiles[`${prefix}Ram`].textContent = formatBytes(m.rss);
    metricTiles[`${prefix}Uptime`].textContent = formatUptime(m.uptime);
    if (prefix === "srv") sidebarUptime.textContent = formatUptime(m.uptime);
  } catch {
    metricTiles[`${prefix}Cpu`].textContent = "—";
    metricTiles[`${prefix}Ram`].textContent = "—";
    metricTiles[`${prefix}Uptime`].textContent = "—";
    if (prefix === "srv") sidebarUptime.textContent = "—";
  }
}

function formatUptime(seconds) {
  const s = Math.floor(Number(seconds) || 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  return `${h}h ${Math.floor((s % 3600) / 60)}m`;
}

function updateSummary() {
  const used = state.users.reduce((sum, user) => sum + Number(user.usedBytes || 0), 0);
  const quota = state.users.reduce((sum, user) => sum + Number(user.quotaBytes || 0), 0);
  summaryUsers.textContent = String(state.users.length);
  summaryDevices.textContent = String(state.devices.length);
  summaryRequests.textContent = String(state.requests.length);
  summaryUsed.textContent = formatBytes(used);
  summaryQuota.textContent = formatBytes(quota);
}

function setMessage(text, ok = false) {
  message.textContent = text;
  message.classList.toggle("ok", Boolean(ok));
}

function deviceInfoHtml(request) {
  const rows = [
    ["Name", request.deviceName],
    ["Platform", request.platform],
    ["Locale", request.locale],
    ["Time zone", request.timeZone],
    ["Screen", request.screenSize],
    ["IP", request.ipAddress],
    ["User agent", request.userAgent],
  ].filter(([, value]) => String(value || "").trim());
  if (!rows.length) return `<span class="muted">No details</span>`;
  return `<div class="deviceInfo">${rows
    .map(
      ([label, value]) => `
    <div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>
  `,
    )
    .join("")}</div>`;
}

function gbToBytes(value) {
  return Math.max(1, value) * 1024 * 1024 * 1024;
}

function bytesToGb(value) {
  return Math.round((Number(value || 0) / 1024 / 1024 / 1024) * 10) / 10;
}

function formatBytes(value) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = Number(value || 0);
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function escapeHtml(value) {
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
