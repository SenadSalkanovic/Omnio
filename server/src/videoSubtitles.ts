import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { Request, Response, Router } from "express";
import { configuredFfmpegPath } from "./mediaIngest.js";

const exec = promisify(execFile);
const ffmpeg = configuredFfmpegPath();
const ffprobeName = ffmpeg.toLowerCase().endsWith(".exe") ? "ffprobe.exe" : "ffprobe";
const ffprobe = path.dirname(ffmpeg) === "." ? ffprobeName : path.resolve(path.dirname(ffmpeg), ffprobeName);
const inputOptions = ["-protocol_whitelist", "file", "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpeg,mpegts,asf,flv,ogg"];
const textCodecs = new Set(["subrip", "ass", "ssa", "mov_text", "webvtt", "text"]);
const maxTrackBytes = 2 * 1024 * 1024;
let activeRequests = 0;

type ProbeStream = { index: number; codec_name: string; tags?: { language?: string; title?: string } };

export async function readSubtitleTracks(source: string) {
  const { stdout } = await exec(ffprobe, [
    "-v", "error", ...inputOptions, "-select_streams", "s",
    "-show_entries", "stream=index,codec_name:stream_tags=language,title", "-of", "json", source,
  ], { timeout: 15000, windowsHide: true, maxBuffer: 256 * 1024 });
  const { streams = [] } = JSON.parse(stdout) as { streams?: ProbeStream[] };
  return streams.filter((stream) => textCodecs.has(stream.codec_name)).map(({ index, tags }) => ({
    id: index,
    language: tags?.language?.slice(0, 35) || "",
    title: tags?.title?.slice(0, 100) || "",
  }));
}

export async function extractSubtitle(source: string, id: number) {
  const { stdout } = await exec(ffmpeg, [
    "-nostdin", "-v", "error", ...inputOptions, "-i", source,
    "-map", `0:${id}`, "-c:s", "webvtt", "-f", "webvtt", "pipe:1",
  ], { timeout: 60000, windowsHide: true, maxBuffer: maxTrackBytes });
  return stdout;
}

export function addSubtitleRoutes(router: Router, sourceFor: (req: Request) => string | null) {
  async function send(req: Request, res: Response) {
    const source = sourceFor(req);
    if (!source) return res.sendStatus(404);
    res.setHeader("Cache-Control", "no-store");
    const trackId = req.params.trackId;
    if (trackId !== undefined && !/^\d+$/.test(String(trackId))) return res.sendStatus(404);
    if (activeRequests >= 4) return res.sendStatus(503);
    activeRequests++;
    try {
      const tracks = await readSubtitleTracks(source);
      if (trackId === undefined) return res.json({ tracks });
      const id = Number(trackId);
      if (!tracks.some((track) => track.id === id)) return res.sendStatus(404);
      return res.type("text/vtt").send(await extractSubtitle(source, id));
    } catch {
      return res.status(503).json({ error: "Embedded subtitles are unavailable." });
    } finally {
      activeRequests--;
    }
  }
  router.get("/:id/subtitles", send);
  router.get("/:id/subtitles/:trackId.vtt", send);
}
