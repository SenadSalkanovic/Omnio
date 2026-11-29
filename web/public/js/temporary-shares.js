import { api, state, formatBytes } from "./core.js";
import { t } from "../i18n.js";

function shareDialog(title) {
  const dialog = document.createElement("dialog");
  dialog.className = "temporaryShareDialog";
  const heading = document.createElement("h2");
  heading.textContent = title;
  heading.id = "temporaryShareTitle";
  dialog.setAttribute("aria-labelledby", heading.id);
  const close = document.createElement("button");
  close.textContent = t("temp_close");
  close.className = "secondary";
  close.type = "button";
  close.addEventListener("click", () => dialog.close());
  const head = document.createElement("header");
  head.className = "temporaryShareHead";
  head.append(heading, close);
  dialog.append(head);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

async function copyLink(url, status) {
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = t("temp_copied");
  } catch {
    status.textContent = url;
  }
}

export function createTemporaryShare(items) {
  if (!state.token || !items.length) return;
  const dialog = shareDialog(t("temp_share"));
  const description = document.createElement("p");
  description.textContent = t("temp_description", { n: items.length });
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.textContent = t("temp_password");
  const password = document.createElement("input");
  password.type = "password";
  password.autocomplete = "new-password";
  password.required = true;
  label.append(password);
  const create = document.createElement("button");
  create.className = "primary";
  create.type = "submit";
  create.textContent = t("temp_create");
  form.append(label, create);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.id = "temporaryShareStatus";
  password.setAttribute("aria-describedby", status.id);
  const result = document.createElement("div");
  result.className = "temporaryShareResult";
  dialog.append(description, form, status, result);
  let timer;
  let shareId;
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    password.value = "";
  });
  const poll = async () => {
    if (!dialog.isConnected) return;
    try {
      const { share } = await api(`/api/temporary-shares/${shareId}`);
      if (!dialog.isConnected) return;
      if (share.state === "preparing") {
        status.textContent = t("temp_preparing");
        timer = setTimeout(poll, 1000);
        return;
      }
      if (share.state !== "ready") {
        status.dataset.state = "error";
        status.textContent = share.error || t("temp_unavailable");
        return;
      }
      status.dataset.state = "ready";
      status.textContent = t("temp_until", { date: new Date(share.expiresAt).toLocaleString() });
      result.replaceChildren();
      const url = document.createElement("input");
      url.readOnly = true;
      url.value = share.url;
      url.setAttribute("aria-label", t("temp_link"));
      const copy = document.createElement("button");
      copy.textContent = t("temp_copy");
      copy.type = "button";
      copy.className = "primary";
      copy.addEventListener("click", () => copyLink(share.url, status));
      result.append(
        url,
        copy,
        revokeButton(share, status, () => {
          result.replaceChildren();
          status.textContent = t("temp_revoked");
        }),
      );
    } catch (error) {
      if (dialog.isConnected) {
        status.textContent = error.message;
        timer = setTimeout(poll, 5000);
      }
    }
  };
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (Array.from(password.value).length < 12 || new TextEncoder().encode(password.value).length > 72) {
      status.textContent = t("temp_password");
      status.dataset.state = "error";
      password.setAttribute("aria-invalid", "true");
      password.focus();
      return;
    }
    create.disabled = true;
    password.removeAttribute("aria-invalid");
    status.dataset.state = "loading";
    status.textContent = t("temp_preparing");
    try {
      const { share } = await api("/api/temporary-shares", {
        method: "POST",
        body: JSON.stringify({ items, password: password.value }),
      });
      password.value = "";
      shareId = share.id;
      form.hidden = true;
      if (dialog.isConnected) {
        result.append(
          revokeButton(share, status, () => {
            clearTimeout(timer);
            result.replaceChildren();
            status.textContent = t("temp_revoked");
          }),
        );
        await poll();
      }
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message;
      create.disabled = false;
    }
  });
}

function revokeButton(share, status, done) {
  const button = document.createElement("button");
  button.textContent = t("temp_revoke");
  button.className = "danger";
  button.type = "button";
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await api(`/api/temporary-shares/${share.id}`, { method: "DELETE" });
      done();
    } catch (error) {
      status.dataset.state = "error";
      status.textContent = error.message;
      button.disabled = false;
    }
  });
  return button;
}

export function showTemporaryShares() {
  const dialog = shareDialog(t("temp_mine"));
  const body = document.createElement("div");
  dialog.append(body);
  return loadTemporaryShares(body);
}

export async function loadTemporaryShares(dialog) {
  dialog.replaceChildren();
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  dialog.append(status);
  try {
    const { shares } = await api("/api/temporary-shares");
    if (!dialog.isConnected) return;
    status.textContent = shares.length ? "" : t("temp_none");
    for (const share of shares) {
      const row = document.createElement("div");
      row.className = "temporaryShareRow";
      const meta = document.createElement("div");
      meta.className = "temporaryShareMeta";
      for (const text of [formatBytes(share.sizeBytes), t(`temp_state_${share.state}`)]) {
        const part = document.createElement("span");
        part.textContent = text;
        meta.append(part);
      }
      if (share.expiresAt) {
        const time = document.createElement("time");
        time.dateTime = new Date(share.expiresAt).toISOString();
        time.textContent = new Date(share.expiresAt).toLocaleString();
        meta.append(time);
      }
      const actions = document.createElement("div");
      actions.className = "temporaryShareActions";
      row.append(meta, actions);
      if (share.url) {
        const copy = document.createElement("button");
        copy.textContent = t("temp_copy");
        copy.type = "button";
        copy.className = "secondary";
        copy.addEventListener("click", () => copyLink(share.url, status));
        actions.append(copy);
      }
      if (["ready", "preparing"].includes(share.state)) actions.append(revokeButton(share, status, () => row.remove()));
      dialog.append(row);
    }
  } catch (error) {
    status.textContent = error.message;
  }
}

document.querySelector("#temporarySharesButton")?.addEventListener("click", showTemporaryShares);
