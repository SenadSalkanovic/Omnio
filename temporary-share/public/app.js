import "../../web/public/appearance-data.js";
import "../../web/public/theme-boot.js";
import { createSharePreviews } from "./previews.js";

const form = document.querySelector("#unlock");
const password = document.querySelector("#password");
const status = document.querySelector("#status");
const files = document.querySelector("#files");
const token = location.hash.slice(1);
// The link secret stays in this tab's memory, never in storage or subsequent navigation URLs.
history.replaceState(null, "", location.pathname);
let expiryTimer;
const previews = createSharePreviews(expire);
window.addEventListener("pagehide", expire);

function expire() {
  clearTimeout(expiryTimer);
  previews.clear();
  files.replaceChildren();
  files.hidden = true;
  form.hidden = true;
  status.dataset.state = "error";
  status.textContent = "Povezava je potekla ali je bila preklicana.";
}

if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
  form.hidden = true;
  status.dataset.state = "error";
  status.textContent = "Povezava ni veljavna. Prosi pošiljatelja za celotno povezavo.";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  button.disabled = true;
  form.setAttribute("aria-busy", "true");
  password.removeAttribute("aria-invalid");
  status.dataset.state = "loading";
  status.textContent = "Preverjam geslo …";
  try {
    const response = await fetch("/unlock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, password: password.value }),
    });
    password.value = "";
    if (!response.ok)
      throw new Error(
        response.status === 429
          ? "Preveč poskusov. Poskusi znova čez 15 minut."
          : response.status === 503
            ? "Strežnik je zaseden. Poskusi znova pozneje."
            : "Povezava ali geslo ni pravilno oziroma je delitev potekla ali bila preklicana.",
      );
    const share = await response.json();
    const listing = await fetch(`/shares/${share.id}`);
    if (!listing.ok) {
      expire();
      return;
    }
    const body = await listing.json();
    files.replaceChildren();
    for (const item of body.items) {
      const row = document.createElement("div");
      row.className = "file";
      const info = document.createElement("div");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = item.name;
      const size = document.createElement("div");
      size.className = "size";
      size.textContent = `${new Intl.NumberFormat().format(item.size)} B`;
      info.append(name, size);
      const link = document.createElement("a");
      link.className = "download";
      link.textContent = "Prenesi";
      link.href = `/shares/${share.id}/files/${item.id}`;
      link.download = item.name;
      row.append(previews.attach(item, link.href), info, link);
      files.append(row);
    }
    form.hidden = true;
    files.hidden = false;
    document.querySelector(".sharePanel").classList.add("hasFiles");
    status.dataset.state = "ready";
    status.textContent = `Na voljo do ${new Date(body.expiresAt).toLocaleString()}.`;
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(expire, Math.max(0, body.expiresAt - Date.now()));
  } catch (error) {
    status.dataset.state = "error";
    password.setAttribute("aria-invalid", "true");
    password.focus();
    status.textContent = error.message || "Prenos ni dosegljiv. Poskusi znova.";
  } finally {
    button.disabled = false;
    form.removeAttribute("aria-busy");
  }
});
