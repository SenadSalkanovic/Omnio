import { cleanupShareFiles } from "./temporaryShareFiles.js";

try {
  await cleanupShareFiles(process.env.SHARE_ROOT || "/var/lib/oblaknest-shares");
} catch {
  console.error("Temporary share cleanup failed; retry on the next timer run.");
  process.exitCode = 1;
}
