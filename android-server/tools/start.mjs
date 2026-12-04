import { once } from "node:events";
import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import express from "express";

async function ready(server) {
  if (!server.listening) await once(server, "listening");
}

async function brandGallery() {
  const icon = process.env.APP_ICON;
  const manifestPath = "web/dist/manifest.webmanifest";
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = manifest.short_name = process.env.APP_NAME;
  manifest.theme_color = "#f7f7f7";
  manifest.background_color = "#f7f7f7";
  await writeFile(manifestPath, JSON.stringify(manifest));
  const icons = [["icon-192.png", 192], ["icon-512.png", 512], ["icon-maskable-512.png", 512]];
  if (!icon) {
    for (const [file] of icons) await copyFile(`web/default-icons/${file}`, `web/dist/icons/${file}`);
    return;
  }
  const info = await stat(icon);
  if (!info.isFile() || info.size > 8 * 1024 * 1024 || !/\.(?:png|svg)$/i.test(icon)) {
    throw new Error("APP_ICON must point to a PNG or SVG file up to 8 MiB.");
  }
  const { default: sharp } = await import("sharp");
  const input = await readFile(icon);
  const outputs = await Promise.all(icons.map(([, size]) =>
    sharp(input, { limitInputPixels: 16_000_000 }).resize(size, size, {
      fit: "contain", background: "#171717",
    }).png().toBuffer()));
  await Promise.all(icons.map(([file], index) => writeFile(`web/dist/icons/${file}`, outputs[index])));
}

async function start() {
  if (process.argv[2] === "admin") {
    const { adminServer } = await import("./admin/server.js");
    await ready(adminServer);
    return;
  }

  await brandGallery();
  if (process.env.API_HOST === "localhost") process.env.API_HOST = "127.0.0.1";
  const { app, apiServer } = await import("./server/src/index.js");
  await ready(apiServer);
  const { address, port } = apiServer.address();
  if (!["127.0.0.1", "0.0.0.0", "::"].includes(address) && process.env.API_HOST !== "::1") {
    await ready(app.listen(port, "127.0.0.1"));
  }
  const certificate = process.env.HOST_TLS_PEM;
  if (certificate) {
    const pem = await readFile(certificate);
    const publicApp = express();
    publicApp.disable("x-powered-by");
    publicApp.use("/admin-api", (_req, res) => res.sendStatus(404));
    publicApp.use(app);
    const server = createServer({ key: pem, cert: pem }, publicApp);
    server.listen(4443, "::");
    await ready(server);
  }
}

await start();
console.log("OMNIO_READY");
