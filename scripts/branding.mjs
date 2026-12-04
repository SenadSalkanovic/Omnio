import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Load .env from the project root. Variables already set in the real
// environment win over values from the file — same convention as
// server/src/config.ts.
const envFile = path.join(repoRoot, ".env");
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (error) {
    console.warn(`Could not load ${envFile}:`, error instanceof Error ? error.message : error);
  }
}

export const appName = process.env.APP_NAME || "Omnio";
export const appNameHtml = appName
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#39;");
const defaultIcon = path.join(repoRoot, "branding/omnio.svg");
const configuredIcon = path.resolve(repoRoot, process.env.APP_ICON || defaultIcon);
export const appIconPath = configuredIcon === path.join(repoRoot, "branding/oblaknest.svg") && !fs.existsSync(configuredIcon)
  ? defaultIcon
  : configuredIcon;
