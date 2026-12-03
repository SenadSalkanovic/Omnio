// External pre-paint bootstrap: works with the server CSP and Tauri assets.
(() => {
  const catalog = window.galleryAppearanceCatalog;
  const root = document.documentElement;
  const { palette: declaredPalette, style: declaredStyle, defaultMode = "system" } = root.dataset;
  const defaultPalette = catalog?.palettes.some(p => p.id === declaredPalette) ? declaredPalette : catalog?.defaultPalette ?? "forest";
  const defaultStyle = catalog?.styles.some(s => s.id === declaredStyle) ? declaredStyle : catalog?.defaultStyle ?? "classic";
  const media = matchMedia("(prefers-color-scheme: dark)");
  const get = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const read = () => {
    const mode = get("galleryTheme");
    return {
      mode: ["system", "light", "dark"].includes(mode) ? mode : defaultMode,
      palette: catalog?.palettes.some(p => p.id === get("galleryPalette")) ? get("galleryPalette") : defaultPalette,
      style: catalog?.styles.some(s => s.id === get("galleryStyle")) ? get("galleryStyle") : defaultStyle,
    };
  };
  const apply = () => {
    const appearance = read();
    const theme = appearance.mode === "system" ? media.matches ? "dark" : "light" : appearance.mode;
    Object.assign(root.dataset, { theme, palette: appearance.palette, style: appearance.style });
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(root).getPropertyValue("--color-surface").trim());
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
