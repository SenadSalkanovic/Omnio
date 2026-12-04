// Optional visual regression check. Uses an existing Playwright/Chromium installation.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import bcrypt from "bcryptjs";
const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const { chromium } = playwright.default || playwright;
import { createTemporaryShareServer } from "../../server/src/temporarySharePublic.ts";
const repo = process.cwd();
const shots = path.join(repo, ".hallmark/shots");
await fs.mkdir(shots, { recursive: true });
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "share-appearance-"));
const token = crypto.randomBytes(32).toString("base64url");
const id = crypto.createHash("sha256").update(token).digest("hex");
const fileId = crypto.randomUUID();
const directory = path.join(temp, "published", id);
await fs.mkdir(directory, { recursive: true });
const bytes = Buffer.from("synthetic download data");
const expiresAt = Date.now() + 86400000;
const manifest = {
  version: 1,
  id,
  expiresAt,
  passwordHash: await bcrypt.hash("synthetic-password", 12),
  items: [
    {
      id: fileId,
      name: "<img src=x onerror=alert(1)>.txt",
      size: bytes.length,
      checksum: crypto.createHash("sha256").update(bytes).digest("hex"),
    },
  ],
};
await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest));
await fs.writeFile(path.join(directory, `${fileId}.bin`), bytes);
const reservation = http.createServer();
reservation.listen(0, "127.0.0.1");
await once(reservation, "listening");
const publicPort = reservation.address().port;
await new Promise((r) => reservation.close(r));
const publicOrigin = `http://localhost:${publicPort}`;
const reader = await createTemporaryShareServer({
  root: temp,
  origin: publicOrigin,
  webRoot: path.join(repo, "build/temporary-share/public"),
});
reader.listen(publicPort, "127.0.0.1");
await once(reader, "listening");
const shared = {
  id,
  state: "ready",
  sizeBytes: bytes.length,
  createdAt: Date.now(),
  expiresAt,
  url: `${publicOrigin}/#${token}`,
};
const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".png": "image/png" };
const ownerServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const json = (body, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (p === "/api/device-requests/status") return json({ status: "approved" });
  if (p === "/api/auth/login")
    return json({
      token: "synthetic-ui-only",
      user: { username: "Fixture" },
      usage: { usedBytes: 23, quotaBytes: 10000000 },
    });
  if (p === "/api/media/timeline") return json({ days: [] });
  if (p === "/api/media") return json({ items: [], usage: { usedBytes: 23, quotaBytes: 10000000 }, nextCursor: null });
  if (p === "/api/people/unnamed") return json({ person: null });
  if (p === "/api/drive/uploads") return json({ uploads: [] });
  if (p === "/api/drive")
    return json({
      items: [
        {
          id: "fixture-file",
          originalName: "File.txt",
          uploadedAt: new Date().toISOString(),
          mimeType: "text/plain",
          isFolder: false,
          sizeBytes: 23,
        },
      ],
      path: [],
      usage: { usedBytes: 23, quotaBytes: 10000000 },
    });
  if (p === "/api/temporary-shares")
    return json(req.method === "POST" ? { share: { ...shared, state: "preparing", url: null } } : { shares: [shared] });
  if (p.startsWith("/api/temporary-shares/")) return json(req.method === "DELETE" ? { ok: true } : { share: shared });
  if (p.startsWith("/api/")) return json({}, 404);
  const file = path.resolve(repo, "web/public", "." + (p === "/" ? "/index.html" : p));
  if (!file.startsWith(path.join(repo, "web/public") + path.sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    let data = await fs.readFile(file);
    if (p === "/") data = Buffer.from(data.toString().replaceAll("{{APP_NAME}}", "Omnio"));
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
ownerServer.listen(0, "127.0.0.1");
await once(ownerServer, "listening");
const ownerOrigin = `http://127.0.0.1:${ownerServer.address().port}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
});
let cases = 0;
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
    colorScheme: "light",
    acceptDownloads: true,
  });
  const errors = [];
  const owner = await context.newPage();
  owner.on("pageerror", (e) => errors.push(e.message));
  await owner.goto(ownerOrigin);
  await owner.evaluate(() => localStorage.setItem("galleryLang", "sl"));
  await owner.reload();
  await owner.locator("#username").fill("fixture");
  await owner.locator("#password").fill("fixture");
  await owner.locator("#signInButton").click();
  await owner.locator("body.authed").waitFor();
  await owner.locator('[data-view="drive"]').click();
  await owner.locator(".driveRow .driveOpen").first().click();
  for (const width of [320, 390]) {
    await owner.setViewportSize({ width, height: 900 });
    const bounds = await owner.locator("#driveSelectionBar").evaluate((row) => {
      const a = row.getBoundingClientRect(),
        b = [...row.querySelectorAll("button")].find(b=>b.textContent==="Deli za 24 ur").getBoundingClientRect();
      return { left: b.left - a.left, right: b.right - a.right };
    });
    assert(bounds.left >= 0 && bounds.right <= 1, "Drive share control must fit its card on mobile");
  }
  await owner.setViewportSize({ width: 1440, height: 900 });
  await owner.locator("#driveSelectionBar").getByRole("button", {name:"Deli za 24 ur",exact:true}).click();
  await owner.locator(".temporaryShareDialog").waitFor();
  const guest = await context.newPage();
  guest.on("pageerror", (e) => errors.push(e.message));
  await guest.goto(shared.url);
  await guest.locator("#password").waitFor();
  assert.equal(await guest.locator("html").getAttribute("data-palette"), "mono", "fresh public sharing uses Monochrome");
  for (const mode of ["light", "dark"])
    for (const palette of ["forest", "phosphor"])
      for (const style of ["classic", "terminal", "minimal", "bohemian", "maximal"]) {
        for (const page of [owner, guest])
          await page.evaluate(
            ({ mode, palette, style }) => {
              window.galleryAppearance.set("galleryTheme", mode);
              window.galleryAppearance.set("galleryPalette", palette);
              window.galleryAppearance.set("galleryStyle", style);
            },
            { mode, palette, style },
          );
        await Promise.all(
          [owner, guest].map((page) =>
            page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))),
          ),
        );
        for (const width of [320, 390, 1440, 1920]) {
          await guest.setViewportSize({ width, height: 900 });
          await owner.setViewportSize({ width, height: 900 });
          const ownerSurface = await owner.locator(".temporaryShareDialog").evaluate((n) => getComputedStyle(n).backgroundColor);
          await guest.waitForFunction(
            (surface) => getComputedStyle(document.querySelector(".sharePanel")).backgroundColor === surface,
            ownerSurface,
          );
          const publicMetrics = await guest.locator(".sharePanel").evaluate((n) => ({
            surface: getComputedStyle(n).backgroundColor,
            rule: getComputedStyle(n).borderRadius,
            font: getComputedStyle(document.body).fontFamily,
            width: n.getBoundingClientRect().width,
            overflow: document.documentElement.scrollWidth > innerWidth,
          }));
          const ownerMetrics = await owner.locator(".temporaryShareDialog").evaluate((n) => ({
            surface: getComputedStyle(n).backgroundColor,
            font: getComputedStyle(n).fontFamily,
            width: n.getBoundingClientRect().width,
            height: n.getBoundingClientRect().height,
            computedHeight: getComputedStyle(n).height,
            scroll: n.scrollWidth,
            client: n.clientWidth,
          }));
          assert.equal(
            publicMetrics.surface,
            ownerMetrics.surface,
            `${mode}/${palette}/${style} uses the same Gallery surface`,
          );
          assert.equal(publicMetrics.font, ownerMetrics.font);
          assert.equal(publicMetrics.overflow, false);
          assert(
            ownerMetrics.width <= width && ownerMetrics.scroll <= ownerMetrics.client + 1,
            "dialog must fit without horizontal scrolling",
          );
          if (width >= 1440)
            assert(ownerMetrics.height < 600, "share forms must not inherit the full-screen viewer height");
          cases++;
          if (palette === "forest" && style === "classic" && [390, 1440].includes(width)) {
            const suffix = `${mode}-${width}`;
            await guest.screenshot({ path: path.join(shots, `public-${suffix}.png`), fullPage: true });
            await owner.screenshot({ path: path.join(shots, `owner-${suffix}.png`), fullPage: true });
          }
        }
      }
  await guest.evaluate(() => {
    galleryAppearance.set("galleryTheme", "light");
    galleryAppearance.set("galleryPalette", "forest");
    galleryAppearance.set("galleryStyle", "classic");
  });
  await guest.setViewportSize({ width: 390, height: 844 });
  await guest.locator("#password").fill("wrong-password");
  await guest.getByRole("button", { name: "Odkleni" }).click();
  await guest.locator('#password[aria-invalid="true"]').waitFor();
  assert.equal(await guest.locator("#status").getAttribute("data-state"), "error");
  await guest.screenshot({ path: path.join(shots, "public-error.png"), fullPage: true });
  await guest.locator("#password").fill("synthetic-password");
  await guest.getByRole("button", { name: "Odkleni" }).click();
  await guest.locator("#files:not([hidden])").waitFor();
  assert.equal(await guest.locator("#files img").count(), 0, "filenames are text, never markup");
  assert.equal(await guest.locator(".name").innerText(), manifest.items[0].name);
  await guest.locator(".filePreview pre").waitFor();
  assert.equal(await guest.locator(".filePreview pre").innerText(), bytes.toString());
  await guest.screenshot({ path: path.join(shots, "public-unlocked-mobile.png"), fullPage: true });
  const [download] = await Promise.all([guest.waitForEvent("download"), guest.locator(".download").click()]);
  assert.equal(await download.failure(), null);
  await owner.setViewportSize({ width: 1440, height: 900 });
  await owner.locator(".temporaryShareDialog input[type=password]").fill("synthetic-password");
  await owner.getByRole("button", { name: "Ustvari povezavo", exact: true }).click();
  await owner.locator(".temporaryShareResult input[readonly]").waitFor();
  assert(await owner.locator(".temporaryShareDialog form").isHidden(), "creation form stays hidden after publication");
  await owner.screenshot({ path: path.join(shots, "owner-ready.png"), fullPage: true });
  await owner.getByRole("button", { name: "Zapri", exact: true }).click();
  await owner.locator('[data-view="settings"]').click();
  await owner.locator("[data-setting=sharing]").click();
  await owner.locator("#temporarySharesButton").click();
  await owner.locator(".temporaryShareRow").waitFor();
  assert(!(await owner.locator(".temporaryShareMeta").innerText()).includes("·"));
  await owner.screenshot({ path: path.join(shots, "owner-list.png"), fullPage: true });

  // Real synthetic media exercises the isolated reader and browser decoders, not an image mock.
  const pdfText = 'BT /F1 18 Tf 20 100 Td (Preview PDF) Tj ET\n';
  const pdfObjects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 180] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(pdfText)} >>\nstream\n${pdfText}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  pdfObjects.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const videoPath = path.join(temp, 'preview.mp4');
  const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', videoPath]);
  assert.equal(ffmpeg.status, 0, 'existing FFmpeg creates the video fixture');
  const fixtures = [
    ['safe.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64')],
    ['safe.pdf', Buffer.from(pdf)],
    ['safe.mp4', await fs.readFile(videoPath)],
    ['literal.html', Buffer.from('<script>window.__previewAttack = true</script>')],
    ['spoof.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="window.__previewAttack=true"></svg>')],
    ['unsupported.zip', Buffer.from('synthetic archive')],
  ];
  manifest.items = [];
  for (const [name, data] of fixtures) {
    const id = crypto.randomUUID();
    await fs.writeFile(path.join(directory, `${id}.bin`), data);
    manifest.items.push({ id, name, size: data.length, checksum: crypto.createHash('sha256').update(data).digest('hex') });
  }
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
  const previews = await context.newPage();
  previews.on('pageerror', e => errors.push(e.message));
  let activePreviews = 0, maxPreviews = 0;
  await previews.route('**/shares/**/files/**', async route => {
    activePreviews++; maxPreviews = Math.max(maxPreviews, activePreviews);
    try { const response = await route.fetch(); await route.fulfill({ response }); }
    finally { activePreviews--; }
  });
  await previews.setViewportSize({ width: 1440, height: 1000 });
  await previews.goto(shared.url);
  await previews.evaluate(() => galleryAppearance.set('galleryPalette', 'mono'));
  await previews.locator('#password').fill('synthetic-password');
  await previews.getByRole('button', { name: 'Odkleni' }).click();
  await previews.locator('.filePreview img').first().waitFor();
  await previews.waitForFunction(() => document.querySelector('.file:has(.name) .filePreview img')?.naturalWidth > 0);
  const pdfLink = previews.getByRole('link', { name: 'Odpri predogled PDF' });
  await pdfLink.waitFor();
  assert.equal(await pdfLink.getAttribute('target'), '_blank');
  assert.equal(await pdfLink.getAttribute('rel'), 'noopener noreferrer', 'native PDF preview has no access to the opener');
  const [pdfPage] = await Promise.all([previews.waitForEvent('popup'), pdfLink.click()]);
  await pdfPage.waitForLoadState('load');
  const pdfFrame = pdfPage.frames().find(frame => frame !== pdfPage.mainFrame());
  assert(pdfFrame, 'native PDF viewer must actually start');
  await pdfFrame.locator('pdf-viewer #plugin').waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await pdfPage.evaluate(() => window.opener), null);
  assert(!pdfPage.url().startsWith('chrome-error:'), 'native PDF navigation is not blocked');
  await pdfPage.screenshot({ path: path.join(shots, 'public-pdf-native.png') });
  await pdfPage.close();
  assert.equal(await previews.locator('.filePreview pre').innerText(), fixtures[3][1].toString(), 'HTML is literal text');
  assert.equal(await previews.evaluate(() => window.__previewAttack), undefined);
  assert(maxPreviews <= 2, 'preview queue stays below the four-transfer session limit');
  await previews.screenshot({ path: path.join(shots, 'public-previews-desktop.png'), fullPage: true });
  const video = previews.locator('video');
  assert.equal(await video.getAttribute('preload'), 'none');
  await video.evaluate(v => v.play());
  await previews.waitForFunction(() => document.querySelector('video').videoWidth > 0);
  await video.evaluate(v => v.pause());
  await previews.setViewportSize({ width: 390, height: 844 });
  assert.equal(await previews.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await previews.screenshot({ path: path.join(shots, 'public-previews-mobile.png'), fullPage: true });
  await previews.evaluate(() => dispatchEvent(new PageTransitionEvent('pagehide')));
  assert.equal(await previews.locator('#files img, #files iframe, #files video').count(), 0, 'leaving the page clears loaded previews');
  await previews.close();
  const noScript = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const plain = await noScript.newPage();
  await plain.goto(publicOrigin);
  assert(await plain.locator("h1").isVisible());
  assert(await plain.locator("noscript").isVisible());
  await noScript.close();
  assert.deepEqual(errors, []);
  console.log(
    `Share appearance: ${cases} theme/style/width cases, Monochrome default, image/text/PDF/video previews, escaped HTML, bounded loading, cleanup, unlock/error/download and no-script content passed.`,
  );
  await context.close();
} finally {
  await browser.close();
  for (const server of [reader, ownerServer]) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await fs.rm(temp, { recursive: true, force: true });
}
