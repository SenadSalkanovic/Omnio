// External pre-paint bootstrap: works with the server CSP and Tauri assets.
(() => {
  const catalog = window.galleryAppearanceCatalog;
  const declaredPalette = document.documentElement.dataset.palette;
  const defaultPalette = catalog?.palettes.some(p => p.id === declaredPalette) ? declaredPalette : "forest";
  const media = matchMedia("(prefers-color-scheme: dark)");
  const get = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const read = () => {
    const mode = get("galleryTheme");
    return {
      mode: ["light", "dark"].includes(mode) ? mode : "system",
      palette: catalog?.palettes.some(p => p.id === get("galleryPalette")) ? get("galleryPalette") : defaultPalette,
      style: catalog?.styles.some(s => s.id === get("galleryStyle")) ? get("galleryStyle") : "classic",
    };
  };
  const apply = () => {
    const appearance = read();
    const theme = appearance.mode === "system" ? media.matches ? "dark" : "light" : appearance.mode;
    Object.assign(document.documentElement.dataset, { theme, palette: appearance.palette, style: appearance.style });
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#161e1a" : "#f5f8f6");
    window.dispatchEvent(new Event("galleryappearancechange"));
  };
  const set = (key, value) => {
    const allowed = key === "galleryTheme" ? ["system", "light", "dark"] : key === "galleryPalette" ? catalog?.palettes.map(p => p.id) : key === "galleryStyle" ? catalog?.styles.map(s => s.id) : [];
    if (!allowed?.includes(value)) return;
    try { localStorage.setItem(key, value); } catch { /* The current window still follows the system when storage is blocked. */ }
    apply();
  };
  window.galleryAppearance = { read, set };
  apply();
  media.addEventListener("change", apply);
  window.addEventListener("storage", event => {
    if (event.key === null || ["galleryTheme", "galleryPalette", "galleryStyle"].includes(event.key)) apply();
  });
})();
