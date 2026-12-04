import { currentLang, t } from "../i18n.js";
import { apiFetch, authHeaders } from "./core.js";

const controls = document.querySelector("#viewerSubtitles");
const choices = document.querySelector("#viewerSubtitleChoice");
const picker = document.querySelector("#viewerSubtitleFile");
const status = document.querySelector("#viewerSubtitleStatus");
const maxBytes = 2 * 1024 * 1024;
let session;

export function subtitleFileAsVtt(name, input) {
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (/\.vtt$/i.test(name) && /^WEBVTT(?:[ \t][^\n]*)?\n/.test(text)) return text;
  if (!/\.srt$/i.test(name)) throw new Error("Unsupported subtitle format");
  const timing = /^(\d{2,}:\d{2}:\d{2}),(\d{3})[ \t]+-->[ \t]+(\d{2,}:\d{2}:\d{2}),(\d{3})[ \t]*$/;
  const cues = text.trim().split(/\n[ \t]*\n/).map((block) => {
    const lines = block.split("\n");
    if (/^\d+$/.test(lines[0].trim())) lines.shift();
    const match = timing.exec(lines.shift()?.trim() || "");
    if (!match || !lines.some((line) => line.trim())) throw new Error("Invalid SRT cue");
    const [, from, fromMs, to, toMs] = match;
    return [`${from}.${fromMs} --> ${to}.${toMs}`, ...lines].join("\n");
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

function option(value, label) {
  const el = document.createElement("option");
  el.value = value;
  el.textContent = label;
  return el;
}

export function clearVideoSubtitles() {
  session?.controller.abort();
  session?.removeTrack?.();
  session = null;
  controls.hidden = true;
  picker.value = "";
  status.textContent = "";
}

export async function showVideoSubtitles(video, path) {
  clearVideoSubtitles();
  const current = { controller: new AbortController(), video, path, active: "" };
  session = current;
  choices.replaceChildren(option("", t("subtitles_off")));
  controls.hidden = false;
  if (!path) return;
  try {
    const response = await apiFetch(path, { headers: authHeaders(), signal: current.controller.signal });
    if (response.status === 404) return;
    if (!response.ok) throw new Error();
    const { tracks } = await response.json();
    if (session !== current) return;
    const local = choices.querySelector('option[value="local"]');
    const languages = new Intl.DisplayNames([currentLang()], { type: "language" });
    for (const track of tracks) {
      const language = track.language !== "und" && /^[a-z]{2,3}$/i.test(track.language)
        ? languages.of(track.language)
        : track.language === "und" ? "" : track.language;
      const label = [track.title, language].filter(Boolean).join(" · ");
      choices.insertBefore(option(String(track.id), label || t("subtitles_track", { number: track.id + 1 })), local);
    }
  } catch {
    if (session === current && !status.textContent) status.textContent = t("subtitles_embedded_error");
  }
}

async function selectSubtitle(current, value, load, label) {
  const revision = current.revision = (current.revision || 0) + 1;
  status.textContent = "";
  try {
    if (load) {
      const text = await load();
      if (session !== current || current.revision !== revision) return;
      const url = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.label = label;
      track.src = url;
      try {
        await new Promise((resolve, reject) => {
          const signal = current.controller.signal;
          function finish(ok) {
            signal.removeEventListener("abort", cancel);
            ok ? resolve() : reject(new Error("Could not load subtitles"));
          }
          function cancel() { finish(false); }
          signal.addEventListener("abort", cancel, { once: true });
          track.addEventListener("load", () => finish(track.track.cues?.length > 0), { once: true });
          track.addEventListener("error", cancel, { once: true });
          current.video.append(track);
          track.track.mode = "hidden";
        });
        if (session !== current || current.revision !== revision) return;
        current.removeTrack?.();
        current.removeTrack = () => track.remove();
        track.track.mode = "showing";
        if (value === "local") current.local = async () => text;
      } finally {
        if (session !== current || current.revision !== revision || track.track.mode !== "showing") track.remove();
        URL.revokeObjectURL(url);
      }
    } else {
      current.removeTrack?.();
      current.removeTrack = null;
    }
    current.active = value;
    if (value === "local") {
      choices.querySelector('option[value="local"]')?.remove();
      choices.append(option(value, label));
    }
  } catch {
    if (session === current && current.revision === revision) {
      status.textContent = t(value === "local" ? "subtitles_error" : "subtitles_embedded_error");
    }
  } finally {
    if (session === current && current.revision === revision) choices.value = current.active;
  }
}

choices.addEventListener("change", () => {
  const current = session;
  if (!current) return;
  const value = choices.value;
  const label = choices.selectedOptions[0].textContent;
  const load = value === "local" ? current.local : value ? async () => {
    const response = await apiFetch(`${current.path}/${value}.vtt`, {
      headers: authHeaders(),
      signal: current.controller.signal,
    });
    if (!response.ok) throw new Error();
    return response.text();
  } : null;
  void selectSubtitle(current, value, load, label);
});

document.querySelector("#viewerAddSubtitle").addEventListener("click", () => picker.click());
picker.addEventListener("change", async () => {
  const current = session;
  const file = picker.files[0];
  picker.value = "";
  if (!current || !file) return;
  const load = async () => {
    if (file.size > maxBytes) throw new Error();
    return subtitleFileAsVtt(file.name, new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
  };
  await selectSubtitle(current, "local", load, file.name);
});
