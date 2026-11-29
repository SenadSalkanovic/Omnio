// Server pane. One poll a second is the whole data flow: the supervisor owns
// the truth (is it up, what is in the log), this file only paints it. Settings
// are pulled into the form once and then left alone, because overwriting an
// input while it is being typed into is the classic way to make a settings
// screen unusable.
//
// window.__TAURI__ exists because tauri.conf.json sets app.withGlobalTauri —
// that is what keeps this file dependency-free and unbundled.
const { invoke } = window.__TAURI__.core;

const el = (id) => document.getElementById(id);
// Every id here matches its key in ServerConfig (config.rs), so the form maps
// to the stored settings without a translation table.
const TEXT_FIELDS = [
  "adminUsername",
  "adminPassword",
  "dataRoot",
  "apiHost",
  "corsOrigins",
  "storageRootAllowlist",
  "jwtSecret",
];
const NUMBER_FIELDS = ["apiPort", "adminPort"];

const status = el("status");
const toggle = el("toggle");
const log = el("log");
let refillForm = true;
let busy = false;

// theme-boot.js applies the same appearance tokens as the gallery.

el("nav").addEventListener("click", (event) => {
  const item = event.target.closest(".navItem");
  if (!item) return;
  for (const button of document.querySelectorAll(".navItem")) button.classList.toggle("active", button === item);
  for (const view of document.querySelectorAll(".view")) {
    view.classList.toggle("active", view.dataset.view === item.dataset.view);
  }
});

/* ---------- rendering ---------- */

function formatUptime(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function render(snapshot) {
  const { running, starting } = snapshot;
  const phase = starting ? "pending" : running ? "ok" : "off";
  status.textContent = starting ? "Starting…" : running ? "Running" : "Stopped";
  status.dataset.state = phase;
  el("stateDot").dataset.state = phase;
  el("uptime").textContent = [
    running ? `Up for ${formatUptime(snapshot.uptimeSecs)}` : status.textContent,
    // Worth saying out loud: a dev run serves the repo, so edits there are live
    // and an installed copy of the same version can behave differently.
    snapshot.packaged ? "" : "project folder build",
  ]
    .filter(Boolean)
    .join(" · ");

  toggle.textContent = starting ? "Starting…" : running ? "Stop" : "Start";
  toggle.disabled = starting || busy;
  toggle.classList.toggle("primary", !running);
  toggle.classList.toggle("secondary", running);

  el("addresses").classList.toggle("hidden", !running);
  el("apiUrl").textContent = snapshot.apiUrl;
  el("openAdmin").disabled = !running;

  const text = snapshot.logs.length ? snapshot.logs.join("\n") : "Nothing yet.";
  if (text !== log.textContent) {
    const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
    log.textContent = text;
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  if (refillForm) {
    fillForm(snapshot.config);
    refillForm = false;
  }
}

function fillForm(config) {
  for (const name of [...TEXT_FIELDS, ...NUMBER_FIELDS]) el(name).value = config[name] ?? "";
  el("autoStart").checked = Boolean(config.autoStart);
}

function readForm() {
  const config = { autoStart: el("autoStart").checked };
  for (const name of TEXT_FIELDS) config[name] = el(name).value.trim();
  for (const name of NUMBER_FIELDS) config[name] = Number(el(name).value) || 0;
  return config;
}

async function refresh() {
  try {
    render(await invoke("server_state"));
  } catch (error) {
    el("startError").textContent = String(error);
  }
}

/* ---------- actions ---------- */

// Wraps anything that starts or stops the server: the pane is unusable while
// one of those is in flight, and a second click would race the first.
async function run(button, errorEl, action) {
  busy = true;
  errorEl.textContent = "";
  const label = button.textContent;
  button.textContent = "Working…";
  button.disabled = true;
  try {
    await action();
    refillForm = true;
  } catch (error) {
    errorEl.textContent = String(error);
  } finally {
    busy = false;
    button.textContent = label;
    button.disabled = false;
    await refresh();
  }
}

toggle.addEventListener("click", async () => {
  const running = status.dataset.state === "ok";
  await run(toggle, el("startError"), () => (running ? invoke("server_stop") : invoke("server_start")));
});

el("save").addEventListener("click", async () => {
  await run(el("save"), el("saveError"), () => invoke("server_save", { config: readForm() }));
});

el("pickFolder").addEventListener("click", async () => {
  const picked = await invoke("pick_data_folder").catch((error) => {
    el("saveError").textContent = String(error);
    return null;
  });
  if (picked) el("dataRoot").value = picked;
});

el("revealPassword").addEventListener("click", (event) => {
  const field = el("adminPassword");
  const hidden = field.type === "password";
  field.type = hidden ? "text" : "password";
  event.target.textContent = hidden ? "Hide" : "Show";
});

// Long enough that nobody has to think about it, and made of characters that
// survive being read off a screen and typed into a phone.
function randomPassword() {
  const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(20)))
    .map((byte) => alphabet[byte % alphabet.length])
    .join("");
}

el("generatePassword").addEventListener("click", () => {
  el("adminPassword").value = randomPassword();
  el("adminPassword").type = "text";
  el("revealPassword").textContent = "Hide";
});

el("regenerateSecret").addEventListener("click", () => {
  el("jwtSecret").value = Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
});

el("copyUrl").addEventListener("click", () => navigator.clipboard.writeText(el("apiUrl").textContent));
el("copyLog").addEventListener("click", () => navigator.clipboard.writeText(log.textContent));
el("openAdmin").addEventListener("click", () => invoke("open_admin"));

refresh();
setInterval(refresh, 1000);
