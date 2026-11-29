import { lazyLoad, resetLazy } from "../../web/public/js/lazy.js";

const limit = 8 * 1024 * 1024;
const imageExtensions = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"]);
const textExtensions = new Set(["txt", "md", "csv", "json", "log", "xml", "html", "css", "js", "ts", "yaml", "yml"]);

export function createSharePreviews(onUnavailable) {
  const controller = new AbortController();
  const objectUrls = new Set();
  const media = new Set();
  const queue = [];
  let active = 0;

  function pump() {
    while (active < 2 && queue.length && !controller.signal.aborted) {
      active++;
      queue.shift()().catch(() => {}).finally(() => { active--; pump(); });
    }
  }

  function attach(item, href) {
    const preview = document.createElement("div");
    preview.className = "filePreview";
    const extension = item.name.split(".").pop().toLowerCase();
    const kind = imageExtensions.has(extension) ? "image" : textExtensions.has(extension) ? "text" : extension === "pdf" ? "pdf" : ["mp4", "webm", "mov", "m4v", "ogv"].includes(extension) ? "video" : null;
    preview.textContent = kind ? "Nalagam predogled …" : "Predogled za to vrsto ni na voljo.";
    if (!kind) return preview;
    if (kind === "pdf") {
      const open = document.createElement("a");
      open.className = "previewOpen";
      open.textContent = "Odpri predogled PDF";
      open.href = href + "/preview";
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      preview.replaceChildren(open);
      return preview;
    }
    if (kind === "video") {
      const video = document.createElement("video");
      video.controls = true;
      video.playsInline = true;
      video.preload = "none";
      video.setAttribute("aria-label", `Predogled: ${item.name}`);
      video.src = href;
      video.addEventListener("error", () => { if (!controller.signal.aborted) preview.textContent = "Video ni podprt. Datoteko lahko preneseš."; });
      media.add(video);
      preview.replaceChildren(video);
      return preview;
    }
    // Same cap as Drive cards; text reads only the first 4 KiB, never the whole document.
    if (kind !== "text" && item.size > limit) {
      preview.textContent = "Za predogled datoteko prenesi (več kot 8 MiB).";
      return preview;
    }
    lazyLoad(preview, () => {
      queue.push(async () => {
        try {
          const response = await fetch(href, { signal: controller.signal, headers: kind === "text" ? { Range: "bytes=0-4095" } : {} });
          if ([401, 410].includes(response.status)) { onUnavailable(); return; }
          if (!response.ok) throw new Error("Preview unavailable");
          if (kind === "text") {
            const pre = document.createElement("pre");
            pre.textContent = (await response.text()).slice(0, 1500);
            if (!controller.signal.aborted) preview.replaceChildren(pre);
            return;
          }
          const blob = await response.blob();
          if (controller.signal.aborted) return;
          const url = URL.createObjectURL(new Blob([blob], { type: `image/${extension === "jpg" ? "jpeg" : extension}` }));
          objectUrls.add(url);
          const element = document.createElement("img");
          element.alt = `Predogled: ${item.name}`;
          element.draggable = false;
          const release = () => { objectUrls.delete(url); URL.revokeObjectURL(url); };
          element.addEventListener("load", release, { once: true });
          element.addEventListener("error", () => { release(); preview.textContent = "Predogled ni na voljo. Datoteko lahko preneseš."; }, { once: true });
          element.src = url;
          media.add(element);
          preview.replaceChildren(element);
        } catch {
          if (!controller.signal.aborted) preview.textContent = "Predogled ni na voljo. Datoteko lahko preneseš.";
        }
      });
      pump();
    });
    return preview;
  }

  function clear() {
    controller.abort();
    queue.length = 0;
    resetLazy();
    for (const element of media) {
      if (element.tagName === "VIDEO") element.pause();
      element.removeAttribute("src");
      if (element.tagName === "VIDEO") element.load();
    }
    media.clear();
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls.clear();
  }

  return { attach, clear };
}
