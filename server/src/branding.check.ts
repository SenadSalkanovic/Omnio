import assert from "node:assert";
import { appName, renderBrandedHtml } from "./branding.js";

const rendered = renderBrandedHtml("<title>{{APP_NAME}}</title><h1>{{APP_NAME}}</h1><p>unrelated</p>", "OblakNest");
assert.strictEqual(rendered, "<title>OblakNest</title><h1>OblakNest</h1><p>unrelated</p>");
assert.ok(!rendered.includes("{{APP_NAME}}"), "placeholder must not survive rendering");
assert.strictEqual(renderBrandedHtml("no placeholder here"), "no placeholder here");
assert.strictEqual(
  renderBrandedHtml("<title>{{APP_NAME}}</title>", '<img src=x onerror="bad()"> & $&'),
  "<title>&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp; $&amp;</title>",
);
assert.strictEqual(renderBrandedHtml("{{APP_NAME}}"), renderBrandedHtml("{{APP_NAME}}", appName));

console.log("branding.check.ts OK");
