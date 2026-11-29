// Thumbnail lazy-loading, shared by the gallery app and the shared-album page.
//
// Native loading="lazy" is unusable here: a render fills a panel in the same
// task that unhides it, so src lands while the browser still has that panel
// laid out as display:none. Chrome defers those loads and never revisits them —
// the grid stays blank forever. One observer drives every thumbnail instead.

// Roughly a screen of lead time, so tiles are ready before they scroll in.
const MARGIN = 600;
const pending = new Map();
const observer = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) start(entry.target);
    }
  },
  { rootMargin: `${MARGIN}px` },
);

function start(element) {
  const load = pending.get(element);
  if (!load) return;
  pending.delete(element);
  observer.unobserve(element);
  load();
}

// Runs `load` once the element is near the viewport.
export function lazyLoad(element, load) {
  pending.set(element, load);
  observer.observe(element);
}

// The observer only delivers once the page gets a rendering opportunity, which
// is one frame away at best and never while the tab is in the background. What
// is already on screen is started from measured layout instead, so a fresh
// render never waits on it.
export function loadVisible() {
  for (const element of [...pending.keys()]) {
    const rect = element.getBoundingClientRect();
    // No layout box at all (a surface that is still hidden) — leave it to the
    // observer rather than treating 0,0 as "on screen" and loading everything.
    if (!rect.width || !rect.height) continue;
    if (
      rect.top < window.innerHeight + MARGIN &&
      rect.bottom > -MARGIN &&
      rect.left < window.innerWidth + MARGIN &&
      rect.right > -MARGIN
    ) {
      start(element);
    }
  }
}

// A tile that leaves the DOM before it ever came into view — a recycled day
// section. Without this the map holds the element (and its section) forever, and
// loadVisible walks it on every scroll.
export function cancelLazy(element) {
  pending.delete(element);
  observer.unobserve(element);
}

// A re-render drops every observed tile on the floor; without this the observer
// and the map keep them all alive.
export function resetLazy() {
  observer.disconnect();
  pending.clear();
}
