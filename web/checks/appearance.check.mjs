import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
const source = await fs.readFile(new URL("../public/theme-boot.js", import.meta.url), "utf8");
const data = await fs.readFile(new URL("../public/appearance-data.js", import.meta.url), "utf8");
const main = await fs.readFile(new URL("../public/index.html", import.meta.url), "utf8");
function boot(initial = {}, dark = false, blocked = false, defaults = {}) {
  const store = new Map(Object.entries(initial));
  const events = new Map();
  const media = { matches: dark, addEventListener: (_, listener) => events.set("system", listener) };
  const root = { dataset: { ...defaults } };
  const window = { addEventListener: (name, listener) => events.set(name, listener), dispatchEvent() {} };
  vm.runInNewContext(data + source, { window, document: { documentElement: root, querySelector: () => null }, matchMedia: () => media, Event,
    localStorage: { getItem: key => { if (blocked) throw Error("blocked"); return store.get(key) ?? null; }, setItem: (key,value) => { if (blocked) throw Error("blocked"); store.set(key,value); } } });
  return { api: window.galleryAppearance, store, root, events, media };
}
const old = boot({ galleryTheme: "dark" });
assert.equal(old.root.dataset.theme, "dark");
assert.equal(old.api.read().palette, "forest");
old.api.set("galleryPalette", "mono"); old.api.set("galleryStyle", "terminal");
assert.equal(old.root.dataset.theme, "dark");
assert.equal(old.root.dataset.palette, "mono");
assert.equal(old.root.dataset.style, "terminal");
old.api.set("galleryPalette", "<invalid>");
assert.equal(old.root.dataset.palette, "mono");
old.api.set("galleryTheme", "system");
old.media.matches = true; old.events.get("system")();
assert.equal(old.root.dataset.theme, "dark");
old.media.matches = false; old.events.get("system")();
assert.equal(old.root.dataset.theme, "light");
old.store.set("galleryPalette", "ocean"); old.events.get("storage")({key:"galleryPalette"});
assert.equal(old.root.dataset.palette, "ocean");
const invalid = boot({galleryTheme:"bad", galleryStyle:"bad",galleryPalette:"bad"},true);
assert.equal(invalid.root.dataset.theme,"dark"); assert.equal(invalid.root.dataset.palette,"forest"); assert.equal(invalid.root.dataset.style,"classic");
assert.doesNotThrow(() => boot({},false,true).api.set("galleryTheme","dark"));
const publicDefault = boot({}, false, false, { palette: "mono" });
assert.equal(publicDefault.root.dataset.palette, "mono", "public sharing defaults to Monochrome");
publicDefault.api.set("galleryPalette", "ocean");
assert.equal(publicDefault.root.dataset.palette, "ocean", "an explicit choice overrides the page default");
publicDefault.store.clear(); publicDefault.events.get("storage")({ key: null });
assert.equal(publicDefault.root.dataset.palette, "mono", "clearing storage restores the declared default");
assert.equal(boot({}, true, true, { palette: "mono" }).root.dataset.palette, "mono");
assert.equal(boot({}, false, false, { palette: "bad" }).root.dataset.palette, "forest");
const galleryDefaults = Object.fromEntries([...main.match(/<html[^>]+>/)[0].matchAll(/data-(default-mode|palette|style)="([^"]+)"/g)]
  .map(([, key, value]) => [key === "default-mode" ? "defaultMode" : key, value]));
const gallery = boot({}, false, false, galleryDefaults);
assert.deepEqual({ ...gallery.api.read() }, { mode: "dark", palette: "mono", style: "sidebar" });
gallery.api.set("galleryTheme", "system");
assert.equal(gallery.root.dataset.theme, "light", "an explicit System choice follows the OS");
const saved = boot({ galleryTheme: "light", galleryPalette: "forest", galleryStyle: "classic" }, true, false, galleryDefaults);
assert.deepEqual({ ...saved.api.read() }, { mode: "light", palette: "forest", style: "classic" });
const manifest = JSON.parse(await fs.readFile(new URL("../../branding/appearance.json",import.meta.url),"utf8"));
const kotlin = await fs.readFile(new URL("../../app/src/main/java/com/example/gallery/ui/theme/AppearancePalettes.kt",import.meta.url),"utf8");
for(const p of manifest.palettes) {
  assert(kotlin.includes(`${p.id.toUpperCase()}("${p.id}"`));
  for(const m of ["dark","light"]) for(const role of ["paper","ink","accent","selected"]) assert(kotlin.includes(p[m][role].slice(1).toUpperCase()));
}
console.log("appearance compatibility, system changes, cross-window updates, validation and Android parity passed");

const green = manifest.palettes.find(p=>p.id==='phosphor');
assert(green, 'dark green must be available on every platform');
const terminalGreen = boot({galleryTheme:'dark',galleryStyle:'terminal',galleryPalette:'phosphor'});
assert.equal(terminalGreen.root.dataset.palette,'phosphor');
assert.equal(terminalGreen.root.dataset.style,'terminal');
assert.equal(terminalGreen.root.dataset.theme,'dark');
function luminance(hex) {
  const rgb=hex.slice(1).match(/../g).map(n=>parseInt(n,16)/255).map(n=>n<=0.04045?n/12.92:((n+0.055)/1.055)**2.4);
  return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
}
for(const mode of ['dark','light']) {
  const colors=green[mode];
  for(const [text,background] of [['ink','paper'],['ink','surface'],['ink-2','surface'],['muted','surface'],['muted','paper-3'],['ink','selected'],['accent-ink','accent']]) {
    const a=luminance(colors[text]),b=luminance(colors[background]);
    assert((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)>=4.5,`${mode} ${text}/${background} must remain readable`);
  }
}
console.log('Dark green + Terminal persistence and light/dark text contrast passed');

const appearanceSource = await fs.readFile(new URL("../public/js/appearance.js", import.meta.url), "utf8");
const appearance = boot({ galleryTheme: "light" });
const controls = new Map();
const control = () => ({ dataset: {}, classList: { toggle() {} }, add() {}, append() {}, addEventListener() {}, querySelectorAll: () => [] });
let syncAppearance;
let resizes = 0;
vm.runInNewContext(appearanceSource.replace(/^import .*;$/gm, "").replace(/^export /gm, "") + "\ninitAppearance();", {
  t: key => key,
  Option: function () {},
  Event,
  window: {
    galleryAppearanceCatalog: manifest,
    galleryAppearance: appearance.api,
    addEventListener: (_, listener) => { syncAppearance = listener; },
    dispatchEvent: event => { if (event.type === "resize") resizes++; },
  },
  document: {
    documentElement: appearance.root,
    createElement: control,
    querySelector: selector => {
      if (!controls.has(selector)) controls.set(selector, control());
      return controls.get(selector);
    },
  },
});
assert.equal(resizes, 0, "initial appearance already has its layout style");
for (const [key, value] of [["galleryTheme", "dark"], ["galleryTheme", "light"], ["galleryPalette", "ocean"]]) {
  appearance.api.set(key, value);
  syncAppearance();
  assert.equal(resizes, 0, "color changes must not recalculate the grid or timeline");
}
appearance.api.set("galleryStyle", "terminal");
syncAppearance();
assert.equal(resizes, 1, "a typography change must update layout");
syncAppearance();
assert.equal(resizes, 1, "unchanged styles must not repeat layout work");
appearance.store.set("galleryStyle", "classic");
appearance.events.get("storage")({ key: "galleryStyle" });
syncAppearance();
assert.equal(resizes, 2, "a style changed in another window must update layout");
console.log("appearance recalculates layout only when the interface style changes");
