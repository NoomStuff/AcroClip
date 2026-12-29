import { spawn } from "node:child_process";
import { parseClipTag } from "../shared/clip-tag";
import type { ClipTag } from "../shared/clip-tag";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import os from "node:os";
import type { AudioTrack } from "../shared/types";
import { readMediaHeader } from "./media-header";
import type { ProbeResult, ProbeStream } from "./media-header";

function binaryPath(name: "ffmpeg" | "ffprobe"): string {
   const suffix = process.platform === "win32" ? ".exe" : "";
   const configured = process.env[name === "ffmpeg" ? "FFMPEG_PATH" : "FFPROBE_PATH"];
   if (configured) return configured;
   const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
   for (const directory of [resources ? join(resources, "media") : "", join(process.cwd(), "resources", "media")]) {
      const candidate = join(directory, `${name}${suffix}`);
      if (directory && existsSync(candidate)) return candidate;
   }
   return `${name}${suffix}`;
}

export interface MediaOptions {
   signal?: AbortSignal;
   duration?: number;
   onProgress?: (fraction: number) => void;
   belowNormal?: boolean;
   timeoutMs?: number;
   maxOutput?: number;
}
/** The file itself is the problem, so reading it again won't help. */
export class UnreadableMedia extends Error {}
/** Fixed arguments, written as in a terminal. */
export const flags = (line: string): string[] => line.split(" ");
export const ffmpegBase = ["-hide_banner", "-loglevel", "error", "-nostdin"];

/**
 * A filter that adds tracks up as loud as the recorder does, into `[mix]`. It lines their starts up and clips where the recorder would.
 * `average` keeps a mix that counts some sound twice from clipping.
 */
export function mixTracks(tracks: readonly number[], { input = 0, average = false } = {}): string {
   const lined = tracks.map((track, index) => `[${input}:${track}]aresample=async=1:first_pts=0[t${index}]`);
   const labels = tracks.map((_, index) => `[t${index}]`).join("");
   return `${lined.join(";")};${labels}amix=inputs=${tracks.length}:duration=longest:normalize=${average ? 1 : 0},aformat=sample_fmts=s32[mix]`;
}

/** Wait for process close before releasing output files, including on cancellation. */
export function runMedia(name: "ffmpeg" | "ffprobe", args: string[], options: MediaOptions = {}): Promise<string> {
   return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
         reject(new Error("Cancelled"));
         return;
      }
      const child = spawn(binaryPath(name), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      if (options.belowNormal && child.pid) {
         try {
            os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
         } catch {}
      }
      let stdout = "",
         stderr = "",
         pending = "";
      let error: Error | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let idleTimer: NodeJS.Timeout | undefined;
      const stop = () => {
         if (killTimer) return;
         child.kill();
         killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      };
      const arm = () => {
         if (idleTimer) clearTimeout(idleTimer);
         if (!killTimer)
            idleTimer = setTimeout(() => {
               error = new Error(`${name} stopped responding.`);
               stop();
            }, options.timeoutMs ?? 120_000);
      };
      options.signal?.addEventListener("abort", stop, { once: true });
      arm();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (data: string) => {
         arm();
         stdout += data;
         if (stdout.length > (options.maxOutput ?? 16 * 1024 * 1024)) {
            error = new Error("This video's details couldn't be read.");
            stop();
         }
         pending += data;
         const lines = pending.split(/\r?\n/);
         pending = lines.pop() ?? "";
         for (const line of lines) {
            const match = /^out_time_us=(\d+)$/.exec(line);
            if (match && options.duration) options.onProgress?.(Math.min(0.99, Number(match[1]) / 1e6 / options.duration));
         }
      });
      child.stderr.on("data", (data: string) => {
         arm();
         stderr = (stderr + data).slice(-8000);
      });
      child.on("error", (failure: Error) => {
         error = failure.message.includes("ENOENT") ? new Error(`${name} is missing from this install. Reinstall AcroClip to get it back.`) : failure;
      });
      child.on("close", (code) => {
         if (idleTimer) clearTimeout(idleTimer);
         if (killTimer) clearTimeout(killTimer);
         options.signal?.removeEventListener("abort", stop);
         if (options.signal?.aborted) reject(new Error("Cancelled"));
         else if (error) reject(error);
         else if (code === 0) resolve(stdout);
         else {
            const reason = mediaFailure(stderr);
            reject(reason ? new UnreadableMedia(reason) : new Error(`${name} exited with code ${code}.`));
         }
      });
   });
}

export function mediaFailure(stderr: string): string {
   const lines = stderr
      .split(/\r?\n/)
      .map((line) => line.replace(/^(?:\[[^\]]*@ [0-9a-fx]+\]\s*)+/i, "").trim())
      .filter((line) => line && !/^Last message repeated|^Task finished with error code|^Terminating thread with return code/i.test(line));
   return [...new Set(lines)].slice(-2).join(" ").slice(0, 500);
}

function audioTrackTitle(tags: ProbeStream["tags"], ordinal: number): string {
   // MP4 stores a track's title as its user-data "name".
   const title = tags?.title?.trim() || tags?.name?.trim();
   if (title) return title;
   const handler = tags?.handler_name?.trim();
   if (handler && !/^(soundhandler|sound media handler|audiohandler|audio media handler)$/i.test(handler)) return handler;
   return ordinal === 0 ? "Master" : `Audio ${ordinal + 1}`;
}
export interface MediaInfo {
   durationFromPackets?: boolean;
   duration: number;
   width: number;
   height: number;
   frameRate: number;
   videoCodec: string;
   tracks: AudioTrack[];
   tag?: ClipTag;
}

const flatSpread = 12;
const thumbnailLookBack = 20;

function frameSpreads(stats: string): number[] {
   const frames: Array<{ low?: number; high?: number }> = [];
   for (const line of stats.split(/\r?\n/)) {
      if (line.startsWith("frame:")) frames.push({});
      const match = /^lavfi\.signalstats\.Y(LOW|HIGH)=(\d+(?:\.\d+)?)$/.exec(line.trim());
      const frame = frames.at(-1);
      if (match && frame) frame[match[1] === "LOW" ? "low" : "high"] = Number(match[2]);
   }
   return frames.map(({ low, high }) => (low === undefined || high === undefined ? 0 : Math.max(0, high - low)));
}
function pickThumbnailFrame(spreads: readonly number[]): number {
   let best = -1;
   for (let index = spreads.length - 1; index >= 0; index--) {
      const spread = spreads[index] ?? 0;
      if (spread > flatSpread) return index;
      if (best < 0 || spread > (spreads[best] ?? 0)) best = index;
   }
   return best;
}

async function decodeKeyframes(source: string, from: number, output: string[], signal: AbortSignal | undefined): Promise<number[]> {
   const stats = await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         "-y",
         "-ss",
         String(from),
         ...flags("-noaccurate_seek -skip_frame nokey -threads 2 -i"),
         source,
         ...flags(
            "-filter_complex [0:v:0]scale=480:-2:out_color_matrix=bt601,format=yuvj420p,split=2[frame][probe];[probe]scale=64:36:flags=area,signalstats,metadata=mode=print:file=-,nullsink -filter_complex_threads 1 -map [frame] -threads 1 -fps_mode passthrough -f image2"
         ),
         ...output,
      ],
      { belowNormal: true, ...(signal ? { signal } : {}) }
   );
   return frameSpreads(stats);
}

async function thumbnailCandidates(
   source: string,
   directory: string,
   from: number,
   signal: AbortSignal | undefined
): Promise<Array<{ file: string; spread: number }>> {
   await rm(directory, { recursive: true, force: true });
   await mkdir(directory);
   const spreads = await decodeKeyframes(source, from, [join(directory, "%04d.jpg")], signal);
   const images = new Set(await readdir(directory));
   const files = spreads.map((spread, index) => ({ file: join(directory, `${String(index + 1).padStart(4, "0")}.jpg`), spread }));
   const present = files.filter(({ file }) => images.has(basename(file)));
   const sizes = await Promise.all(present.map(({ file }) => stat(file).then((info) => info.size)));
   return present.filter((_, index) => (sizes[index] ?? 0) > 0);
}

export async function createThumbnail(
   source: string,
   output: string,
   duration: number,
   { at, ...options }: Pick<MediaOptions, "signal"> & { at?: number | undefined } = {}
): Promise<void> {
   const inputPath = resolve(source),
      outputPath = resolve(output);
   if (process.platform === "win32" ? inputPath.toLowerCase() === outputPath.toLowerCase() : inputPath === outputPath)
      throw new Error("A thumbnail must not overwrite its source video.");
   await rm(output, { force: true });
   const length = Number.isFinite(duration) && duration > 0 ? duration : 0;
   const earlier = `${output}.earlier`;
   let candidates = false;
   const fromKeyframes = async () => {
      const spreads = await decodeKeyframes(source, Math.max(0, length - 1), ["-update", "1", output], options.signal);
      if (!spreads.length || !(await stat(output)).size) throw new Error("No thumbnail frame was decoded.");
      if ((spreads.at(-1) ?? 0) > flatSpread || length <= 1.5) return;
      candidates = true;
      const frames = await thumbnailCandidates(source, earlier, Math.max(0, length - thumbnailLookBack), options.signal).catch((error: unknown) => {
         if (options.signal?.aborted) throw error;
         return [];
      });
      const chosen = frames[pickThumbnailFrame(frames.map((frame) => frame.spread))];
      if (chosen) await rename(chosen.file, output);
   };
   const fromFrame = async (time: number) => {
      await runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            "-y",
            "-ss",
            String(time),
            ...flags("-threads 2 -i"),
            source,
            ...flags("-map 0:v:0 -vf scale=480:-2:out_color_matrix=bt601 -pix_fmt yuvj420p -filter_threads 1 -threads 1 -frames:v 1 -f image2 -update 1"),
            output,
         ],
         { ...options, belowNormal: true }
      );
      if ((await stat(output)).size === 0) throw new Error("No thumbnail frame was decoded.");
   };
   const fromStart = () => fromFrame(Math.min(length * 0.2, 2));
   try {
      if (at !== undefined) await fromFrame(at);
      else if (length > 0) await fromKeyframes();
      else await fromStart();
   } catch (error) {
      if (options.signal?.aborted) throw error;
      await rm(output, { force: true });
      await fromStart();
   } finally {
      if (candidates) await rm(earlier, { recursive: true, force: true }).catch(() => undefined);
   }
}
async function ffprobeResult(path: string, options: Pick<MediaOptions, "signal" | "belowNormal">): Promise<ProbeResult> {
   const value: unknown = JSON.parse(await runMedia("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path], options));
   if (!value || typeof value !== "object") throw new Error("This video's details couldn't be read.");
   return value as ProbeResult;
}
export async function probe(path: string, options: Pick<MediaOptions, "signal" | "belowNormal"> = {}): Promise<MediaInfo> {
   if (options.signal?.aborted) throw new Error("Cancelled");
   const header = await readMediaHeader(path);
   if (options.signal?.aborted) throw new Error("Cancelled");
   return mediaInfo(path, header ?? (await ffprobeResult(path, options)), options);
}
/** Skips the in-process header reader, so tests can hold it to ffprobe's answer. */
export async function probeWithFfprobe(path: string, options: Pick<MediaOptions, "signal" | "belowNormal"> = {}): Promise<MediaInfo> {
   return mediaInfo(path, await ffprobeResult(path, options), options);
}
async function mediaInfo(path: string, result: ProbeResult, options: Pick<MediaOptions, "signal" | "belowNormal">): Promise<MediaInfo> {
   if (!Array.isArray(result.streams)) throw new UnreadableMedia("This file has no video in it.");
   const video = result.streams.find((stream) => stream.codec_type === "video");
   let duration = Number(result.format?.duration);
   const durationFromPackets = !Number.isFinite(duration) || duration <= 0;
   if (video?.width && video.height && durationFromPackets) {
      // Streaming WebM files may omit Duration, or incorrectly declare zero.
      const progress = await runMedia("ffmpeg", [...ffmpegBase, "-i", path, "-map", "0:v:0", "-c", "copy", "-progress", "pipe:1", "-f", "null", "-"], {
         belowNormal: true,
         ...options,
      });
      duration = Math.max(0, ...Array.from(progress.matchAll(/^out_time_us=(\d+)$/gm), (match) => Number(match[1]) / 1e6));
   }
   if (!video || !Number.isFinite(duration) || duration <= 0 || !video.width || !video.height) throw new UnreadableMedia("This file has no video in it.");
   const rate = video.avg_frame_rate?.split("/").map(Number);
   const frameRate = rate?.[1] ? (rate[0] ?? 30) / rate[1] : 30;
   const tag = parseClipTag(result.format?.tags?.["acroclip"]);
   return {
      ...(tag ? { tag } : {}),
      ...(durationFromPackets ? { durationFromPackets: true } : {}),
      duration,
      width: video.width,
      height: video.height,
      frameRate: Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 30,
      videoCodec: video.codec_name ?? "unknown",
      tracks: result.streams
         .filter((stream) => stream.codec_type === "audio")
         .map((stream, ordinal) => ({
            index: stream.index ?? ordinal,
            title: audioTrackTitle(stream.tags, ordinal),
            codec: stream.codec_name ?? "unknown",
         })),
   };
}

export function keyframeStripFrames(duration: number): number {
   return Math.max(2, Math.min(48, Math.round(Number.isFinite(duration) ? duration : 0)));
}
export function keyframeStripColumns(frames: number): number {
   return Math.min(frames, 8);
}

export async function createKeyframeStrip(source: string, output: string, duration: number, frames = keyframeStripFrames(duration)): Promise<void> {
   if (!(duration > 0)) throw new Error("The clip has no duration to sample.");
   const temporary = `${output}.partial.jpg`;
   const columns = keyframeStripColumns(frames);
   const make = (discard: boolean) =>
      runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            "-y",
            // Dropping other packets in the demuxer skips reading most of the file.
            ...(discard ? ["-discard", "nokey"] : []),
            ...flags("-skip_frame nokey -threads 2 -i"),
            source,
            ...flags("-map 0:v:0 -an"),
            // Each slot shows the keyframe at or before its start. Cloning the last keyframe
            // past the end fills the final slots, which would otherwise flush as black padding.
            "-vf",
            `tpad=stop_mode=clone:stop_duration=${Math.ceil(duration)},fps=${(frames / duration).toFixed(6)}:round=down,scale=-2:240:flags=bilinear:out_color_matrix=bt601,tile=${columns}x${Math.ceil(frames / columns)}`,
            ...flags("-frames:v 1 -q:v 6 -filter_threads 1"),
            // Progress lines keep the stall timeout from killing a long single-image encode.
            ...flags("-progress pipe:1 -f image2"),
            temporary,
         ],
         { belowNormal: true }
      ).then(() => stat(temporary).then((info) => info.size > 0));
   await rm(temporary, { force: true });
   try {
      // Some containers don't flag keyframes, so nothing survives the discard. Decoding finds them.
      const made = await make(true).catch(() => false);
      if (!made && !(await make(false))) throw new Error("No keyframes were decoded.");
      await rename(temporary, output);
   } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
   }
}

interface ShareRung {
   /** The shorter side, so portrait video steps down like landscape. */
   lines: number;
   /** Set when frames are dropped to a steady rate. Otherwise every frame keeps its own time. */
   frameRate?: number;
}

const maximumFrameRate = 60;

function shareLines({ width, height }: Pick<MediaInfo, "width" | "height">): number[] {
   const top = Math.max(2, Math.floor(Math.min(width, height, 1080) / 2) * 2);
   return [top, ...[720, 540, 360].filter((step) => step < top)];
}

function passQuantizer(stats: string): number | undefined {
   const values = Array.from(stats.matchAll(/ q:(\d+(?:\.\d+)?)/g), (match) => Number(match[1]));
   return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

type ShareSource = Pick<MediaInfo, "width" | "height" | "frameRate">;

function measuredRung(info: ShareSource): ShareRung {
   const steps = shareLines(info);
   return { lines: steps.find((lines) => lines <= 720) ?? steps[0]!, ...(info.frameRate > maximumFrameRate + 1 ? { frameRate: maximumFrameRate } : {}) };
}

// Quantizer steps calibrated against VMAF on 10 to 40 MB recordings: up to 29 keeps full height, from 39 fewer blocks look better, from 44 half the frames at double bits look better.
const tallerQuantizer = 29;
const smallerQuantizer = 39;
const halfRateQuantizer = 44;

export function chooseShareRung(info: ShareSource, quantizer: number): ShareRung {
   const measured = measuredRung(info);
   const steps = shareLines(info);
   const frameRate = Math.min(info.frameRate, maximumFrameRate);
   if (quantizer <= tallerQuantizer) return { ...measured, lines: steps[0]! };
   if (quantizer <= smallerQuantizer) return measured;
   const smaller = steps[steps.indexOf(measured.lines) + 1] ?? measured.lines;
   if (quantizer <= halfRateQuantizer || frameRate <= 40) return { ...measured, lines: smaller };
   return { lines: smaller, frameRate: frameRate / 2 };
}

interface EncodeOptions extends Pick<MediaOptions, "signal"> {
   threads: number;
   /** Encodes only what runs from here for `info.duration` seconds. */
   from?: number | undefined;
   /** The tracks to mix into its sound, instead of the first track. */
   sound?: readonly number[] | undefined;
   onProgress?: (fraction: number, adjusting: boolean) => void;
}

/** Bits the MP4 index takes per second: about 16 bytes for each video frame and 8 for each audio packet. */
const indexRate = 11_000;

/** Encodes `source` into `output` at or under `targetMB`, at the size and frame rate that look best for the bits. */
export async function encodeShareable(
   source: string,
   output: string,
   passLog: string,
   info: MediaInfo,
   targetMB: number,
   options: EncodeOptions
): Promise<void> {
   const tooSmall = () => new Error("This clip can't get that small. Choose a larger size.");
   const maximum = Math.floor(targetMB * 1_000_000);
   const totalRate = (maximum * 8) / info.duration;
   const audioRate = info.tracks.length && options.sound?.length !== 0 ? Math.min(128000, Math.max(32000, Math.floor(totalRate * 0.12))) : 0;
   const threads = String(options.threads);
   const filterThreads = String(options.threads === 0 ? 4 : Math.max(1, Math.min(4, Math.floor(options.threads / 2))));
   const run = (rung: ShareRung, videoRate: number, pass: 1 | 2, destination: string[], [from, to]: [number, number], adjusting = false) =>
      runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            "-filter_threads",
            filterThreads,
            ...flags("-filter_complex_threads 1 -y -threads"),
            threads,
            ...(options.from === undefined ? [] : ["-ss", String(options.from), "-t", String(info.duration)]),
            "-i",
            source,
            ...flags("-map 0:v:0 -vf"),
            `scale=w='if(gte(iw,ih),-2,${rung.lines})':h='if(gte(iw,ih),${rung.lines},-2)':flags=lanczos${rung.frameRate ? `,fps=${rung.frameRate}` : ""}`,
            // Game Bar and phone clips space their frames unevenly. A steady rate would drop some and repeat others.
            ...flags("-fps_mode vfr -enc_time_base 1:90000 -c:v libx264 -preset fast -threads"),
            threads,
            ...flags("-pix_fmt yuv420p -b:v"),
            String(Math.floor(videoRate)),
            "-passlogfile",
            passLog,
            ...flags(`-progress pipe:1 -pass ${pass}`),
            ...destination,
         ],
         {
            ...(options.signal ? { signal: options.signal } : {}),
            belowNormal: true,
            duration: info.duration,
            onProgress: (fraction) => options.onProgress?.(from + fraction * (to - from), adjusting),
         }
      );
   const measure = (rung: ShareRung, rate: number, span: [number, number]) =>
      run(rung, rate, 1, ["-an", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"], span);
   let videoRate = totalRate * 0.98 - audioRate - indexRate;
   const lowest = 25_000;
   if (videoRate < lowest) throw tooSmall();
   const measured = measuredRung(info);
   await measure(measured, videoRate, [0, 0.3]);
   const quantizer = passQuantizer(await readFile(`${passLog}-0.log`, "utf8").catch(() => ""));
   const rung = quantizer === undefined ? measured : chooseShareRung(info, quantizer);
   const again = rung.lines !== measured.lines || rung.frameRate !== measured.frameRate;
   if (again) await measure(rung, videoRate, [0.3, 0.5]);
   const start = again ? 0.5 : 0.3;
   const { sound } = options;
   const track = !sound ? ["-map", "0:a:0?"] : sound.length === 1 ? ["-map", `0:${sound[0]}`] : ["-filter_complex", mixTracks(sound), "-map", "[mix]"];
   const audio = audioRate ? [...track, "-c:a", "aac", "-b:a", String(audioRate)] : ["-an"];
   for (let attempt = 0; attempt < 3; attempt++) {
      await run(rung, videoRate, 2, [...audio, "-movflags", "+faststart", "-f", "mp4", output], [start, 0.99], attempt > 0);
      const { size } = await stat(output);
      if (size <= maximum) return;
      // The first pass still describes the video, so only the second runs again, lower by what it overshot.
      videoRate = (videoRate - ((size - maximum) * 8) / info.duration) * 0.985;
      if (videoRate < lowest) break;
   }
   throw tooSmall();
}

export async function loudnessEnvelope(path: string, duration: number, buckets = 240, options: Pick<MediaOptions, "signal"> = {}): Promise<number[]> {
   if (!(duration > 0)) return [];
   const samples = Math.max(1, Math.ceil((8000 * duration) / buckets));
   const output = await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         "-i",
         path,
         ...flags("-map 0:a:0 -vn -af"),
         `aresample=8000,aformat=channel_layouts=mono,asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`,
         ...flags("-f null -"),
      ],
      { ...options, belowNormal: true }
   );
   return Array.from(output.matchAll(/RMS_level=(-?[\d.]+|-inf)/g), (match) => {
      const level = match[1] === "-inf" ? -Infinity : Number(match[1]);
      return Number.isFinite(level) ? Math.min(1, Math.max(0, (level + 60) / 60)) : 0;
   });
}
