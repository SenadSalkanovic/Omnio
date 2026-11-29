import { t } from "../i18n.js";

export function refreshAppearanceTexts() {
  const catalog = window.galleryAppearanceCatalog;
  if (!catalog) return;
  for (const p of catalog.palettes) document.querySelector(`[data-palette-label="${p.id}"]`).textContent = p.id === "forest" ? t("palette_forest") : t(`palette_${p.id}`);
  for (const s of catalog.styles) document.querySelector(`#appearanceStyle option[value="${s.id}"]`).textContent = t(`style_${s.id}`);
  document.querySelector("#appearanceDescription").textContent = t(`style_${window.galleryAppearance.read().style}_description`);
}

export function initAppearance() {
  const { palettes, styles } = window.galleryAppearanceCatalog;
  const select = document.querySelector("#appearanceStyle");
  for (const s of styles) select.add(new Option(s.label, s.id));
  const choices = document.querySelector("#appearancePalettes");
  const extra = document.querySelector("#extraPalettes") || choices;
  for (const p of palettes) {
    const label = document.createElement("label");
    label.className = "paletteChoice";
    const radio = document.createElement("input");
    radio.type = "radio"; radio.name = "palette"; radio.value = p.id;
    const swatch = document.createElement("span");
    swatch.className = `paletteSwatch swatch-${p.id}`;
    const name = document.createElement("span");
    name.dataset.paletteLabel = p.id;
    label.append(radio, swatch, name); (palettes.indexOf(p) < 3 ? choices : extra).append(label);
    radio.addEventListener("change", () => window.galleryAppearance.set("galleryPalette", radio.value));
  }
  document.querySelector("#appearanceMode").addEventListener("change", e => window.galleryAppearance.set("galleryTheme", e.target.value));
  select.addEventListener("change", e => window.galleryAppearance.set("galleryStyle", e.target.value));
  let layoutStyle = window.galleryAppearance.read().style;
  const sync = () => {
    const a = window.galleryAppearance.read();
    document.querySelector("#appearanceMode").value = a.mode;
    select.value = a.style;
    for (const group of [choices, extra]) group.querySelectorAll("input").forEach(input => input.checked = input.value === a.palette);
    const more = document.querySelector("#morePalettes");
    if (more && palettes.findIndex(p => p.id === a.palette) >= 3) more.open = true;
    const dark = document.documentElement.dataset.theme === "dark";
    document.querySelector(".iconMoon").classList.toggle("hidden", dark);
    document.querySelector(".iconSun").classList.toggle("hidden", !dark);
    refreshAppearanceTexts();
    // Only interface styles change typography and the virtual grid's reserved heights.
    if (a.style !== layoutStyle) {
      layoutStyle = a.style;
      window.dispatchEvent(new Event("resize"));
    }
  };
  window.addEventListener("galleryappearancechange", sync);
  sync();
}
