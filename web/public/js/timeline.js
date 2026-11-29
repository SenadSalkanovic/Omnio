// Year scrubber along the grid's scroll position (desktop only).
import { currentLang } from "../i18n.js";
import { state, MEDIA_VIEWS } from "./core.js";
import { grid, timeline, timelineYears, timelineHandle, timelineTip } from "./dom.js";

let timelineMarks = [];

function timelineScrollRange() {
  return document.documentElement.scrollHeight - window.innerHeight;
}

export function buildTimeline() {
  const active = state.token && MEDIA_VIEWS.has(state.view);
  const sections = active ? [...grid.querySelectorAll(".day")] : [];
  const range = timelineScrollRange();
  if (!sections.length || range <= 0 || window.innerWidth <= 900) {
    timeline.classList.add("hidden");
    return;
  }
  timeline.classList.remove("hidden");
  timelineMarks = sections.map((section) => ({
    scroll: Math.min(Math.max(section.getBoundingClientRect().top + window.scrollY - 70, 0), range),
    ts: section.dataset.ts,
  }));
  timelineYears.innerHTML = "";
  const trackHeight = timeline.clientHeight;
  let lastYear = null;
  let lastTop = -Infinity;
  for (const mark of timelineMarks) {
    const year = new Date(mark.ts).getFullYear();
    if (!Number.isFinite(year) || year === lastYear) continue;
    lastYear = year;
    const top = (mark.scroll / range) * trackHeight;
    if (top - lastTop < 24) continue;
    lastTop = top;
    const label = document.createElement("span");
    label.textContent = year;
    label.style.top = `${top}px`;
    timelineYears.append(label);
  }
  updateTimelineHandle();
}

function updateTimelineHandle() {
  if (timeline.classList.contains("hidden")) return;
  const range = timelineScrollRange();
  const fraction = range > 0 ? Math.min(1, window.scrollY / range) : 0;
  timelineHandle.style.top = `${fraction * timeline.clientHeight}px`;
  const scroll = fraction * range;
  let current = timelineMarks[0];
  for (const mark of timelineMarks) {
    if (mark.scroll <= scroll + 1) current = mark;
  }
  const date = current ? new Date(current.ts) : null;
  timelineTip.textContent =
    date && !Number.isNaN(date.getTime())
      ? date.toLocaleDateString(currentLang(), { month: "short", year: "numeric" })
      : "";
}

function scrubTo(clientY) {
  const rect = timeline.getBoundingClientRect();
  const fraction = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  window.scrollTo({ top: fraction * timelineScrollRange() });
}

timeline.addEventListener("pointerdown", (event) => {
  timeline.classList.add("dragging");
  scrubTo(event.clientY);
  try {
    timeline.setPointerCapture(event.pointerId);
  } catch {
    /* pointer already gone (e.g. synthetic events) — drag still tracks via pointermove */
  }
});
timeline.addEventListener("pointermove", (event) => {
  if (timeline.classList.contains("dragging")) scrubTo(event.clientY);
});
timeline.addEventListener("pointerup", () => timeline.classList.remove("dragging"));
timeline.addEventListener("pointercancel", () => timeline.classList.remove("dragging"));
window.addEventListener("scroll", updateTimelineHandle, { passive: true });
window.addEventListener("resize", () => requestAnimationFrame(buildTimeline));
