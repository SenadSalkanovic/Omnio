import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Own small .env loader, same convention as config.ts and admin/server.ts —
// safe to call again even if config.ts already loaded it.
const envFile = path.join(__dirname, "..", "..", ".env");
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // Missing or unreadable .env is fine; the default applies.
  }
}

export const appName = process.env.APP_NAME || "OblakNest";

export function renderBrandedHtml(html: string, name = appName): string {
  const escaped = name
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
  return html.replaceAll("{{APP_NAME}}", () => escaped);
}
