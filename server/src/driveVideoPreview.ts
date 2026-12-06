import { ensurePayloadDirectory, syncDirectory } from "./payloadWrites.js";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ffmpegPreview, withDerivativeSlot } from "./mediaIngest.js";
import { beginStorageWrite } from "./storageWrites.js";

const jobs = new Map<string, AbortController>();
const failures = new Map<string, ReturnType<typeof setTimeout>>();

export function driveVideoPreviewStatus(output: string) {
  if (existsSync(output)) return "ready";
  if (jobs.has(output)) return "preparing";
  return failures.has(output) ? "failed" : "idle";
}

export function prepareDriveVideoPreview(source: string, output: string, key?: Buffer) {
  const status = driveVideoPreviewStatus(output);
  if (status === "ready" || status === "preparing") return status;
  if (jobs.size >= 8) return "busy";
  const release = beginStorageWrite();
  clearTimeout(failures.get(output));
  failures.delete(output);
  const job = new AbortController();
  jobs.set(output, job);
  const partial = `${output}.partial.mp4`;
  void withDerivativeSlot(async () => {
    if (job.signal.aborted) return;
    await ensurePayloadDirectory(path.dirname(output));
    if (!(await ffmpegPreview(source, partial, job.signal, key))) throw new Error("Could not prepare video.");
    if (!job.signal.aborted) {
      await fsp.rename(partial, output);
      await syncDirectory(path.dirname(output));
    }
  })
    .catch(() => {
      if (!job.signal.aborted) {
        failures.set(output, setTimeout(() => failures.delete(output), 60000).unref());
      }
    })
    .finally(async () => {
      await fsp.unlink(partial).catch(() => undefined);
      if (job.signal.aborted) await fsp.unlink(output).catch(() => undefined);
      jobs.delete(output);
      release();
    });
  return "preparing";
}

export async function removeDriveVideoPreview(output: string) {
  const job = jobs.get(output);
  job?.abort();
  clearTimeout(failures.get(output));
  failures.delete(output);
  await fsp.unlink(output).catch(() => undefined);
  if (!job) await fsp.unlink(`${output}.partial.mp4`).catch(() => undefined);
}
