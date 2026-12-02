import { spawn } from "node:child_process";
import { parseClipTag } from "../shared/clip-tag";
import type { ClipTag } from "../shared/clip-tag";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import os from "node:os";
import type { AudioTrack } from "../shared/types";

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
   /** Bytes the tool may print before it counts as runaway. */
   maxOutput?: number;
}
export const ffmpegBase = ["-hide_banner", "-loglevel", "error", "-nostdin"];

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
         } catch {
            /* Best effort. */
         }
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
            error = new Error("Media analysis returned too much data.");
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
         error = failure.message.includes("ENOENT")
            ? new Error(`${name} is missing. Install the bundled media tools or configure its executable path.`)
            : failure;
      });
      child.on("close", (code) => {
         if (idleTimer) clearTimeout(idleTimer);
         if (killTimer) clearTimeout(killTimer);
         options.signal?.removeEventListener("abort", stop);
         if (options.signal?.aborted) reject(new Error("Cancelled"));
         else if (error) reject(error);
         else if (code === 0) resolve(stdout);
         else reject(new Error(mediaFailure(stderr) || `${name} exited with code ${code}.`));
      });
   });
}

/**
 * The lines of ffmpeg's error output that say why it stopped. A damaged video makes the decoder
 * report every broken frame, and hundreds of those say less than the last one or two.
 */
export function mediaFailure(stderr: string): string {
   const lines = stderr
      .split(/\r?\n/)
      // "[h264 @ 0000020b707b0c40]" names a decoder instance. It differs per run and says nothing.
      .map((line) => line.replace(/^(?:\[[^\]]*@ [0-9a-fx]+\]\s*)+/i, "").trim())
      .filter((line) => line && !/^Last message repeated|^Task finished with error code|^Terminating thread with return code/i.test(line));
   return [...new Set(lines)].slice(-2).join(" ").slice(0, 500);
}

interface ProbeStream {
   index?: number;
   codec_type?: string;
   codec_name?: string;
   width?: number;
   height?: number;
   avg_frame_rate?: string;
   tags?: { title?: string; name?: string; handler_name?: string };
}
interface ProbeResult {
   format?: { duration?: string; tags?: Record<string, string> };
   streams?: ProbeStream[];
}
export function audioTrackTitle(tags: ProbeStream["tags"], ordinal: number): string {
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
   /** What the file says about itself, when AcroClip saved it. */
   tag?: ClipTag;
}

/**
 * A frame whose middle 80% of pixels spans at most this many brightness levels is a loading screen, a fade or
 * a flash. A scene, even a dark one, spreads further.
 */
export const flatSpread = 12;
// How far back from the end a thumbnail may look for a frame that shows something.
const thumbnailLookBack = 20;

/** Each frame's brightness spread, from ffmpeg's signalstats as the metadata filter prints them. */
export function frameSpreads(stats: string): number[] {
   const frames: Array<{ low?: number; high?: number }> = [];
   for (const line of stats.split(/\r?\n/)) {
      if (line.startsWith("frame:")) frames.push({});
      const match = /^lavfi\.signalstats\.Y(LOW|HIGH)=(\d+(?:\.\d+)?)$/.exec(line.trim());
      const frame = frames.at(-1);
      if (match && frame) frame[match[1] === "LOW" ? "low" : "high"] = Number(match[2]);
   }
   return frames.map(({ low, high }) => (low === undefined || high === undefined ? 0 : Math.max(0, high - low)));
}
/** The latest frame that isn't flat, or the most spread one, latest first, when every frame is. */
export function pickThumbnailFrame(spreads: readonly number[]): number {
   let best = -1;
   for (let index = spreads.length - 1; index >= 0; index--) {
      const spread = spreads[index] ?? 0;
      if (spread > flatSpread) return index;
      if (best < 0 || spread > (spreads[best] ?? 0)) best = index;
   }
   return best;
}

/**
 * Decodes only the keyframes from `from` to the end, measuring how flat each one is on a tiny copy. The
 * keyframes are written with `output`, and their spreads come back in order.
 */
async function decodeKeyframes(source: string, from: number, output: string[], signal: AbortSignal | undefined): Promise<number[]> {
   const stats = await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         "-y",
         "-ss",
         String(from),
         "-noaccurate_seek",
         "-skip_frame",
         "nokey",
         "-threads",
         "2",
         "-i",
         source,
         "-filter_complex",
         "[0:v:0]scale=480:-2,format=yuvj420p,split=2[frame][probe];[probe]scale=64:36:flags=area,signalstats,metadata=mode=print:file=-,nullsink",
         "-filter_complex_threads",
         "1",
         "-map",
         "[frame]",
         "-threads",
         "1",
         // Container indexes can seek before the last keyframe. Every decoded keyframe is kept, without
         // decoding the frames between them.
         "-fps_mode",
         "passthrough",
         "-f",
         "image2",
         ...output,
      ],
      { belowNormal: true, ...(signal ? { signal } : {}) }
   );
   return frameSpreads(stats);
}

/** Writes each keyframe from `from` to the end as a thumbnail candidate. Returns the candidates in order. */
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

export async function createThumbnail(source: string, output: string, duration: number, options: Pick<MediaOptions, "signal"> = {}): Promise<void> {
   const inputPath = resolve(source),
      outputPath = resolve(output);
   if (process.platform === "win32" ? inputPath.toLowerCase() === outputPath.toLowerCase() : inputPath === outputPath)
      throw new Error("A thumbnail must not overwrite its source video.");
   await rm(output, { force: true });
   const length = Number.isFinite(duration) && duration > 0 ? duration : 0;
   const earlier = `${output}.earlier`;
   let candidates = false;
   const fromKeyframes = async () => {
      // Clips end on the moment, so the last keyframe usually is the thumbnail. It is written straight to the
      // output, each keyframe over the one before. Only a flat one, like a loading screen or a fade to black,
      // is worth looking further back for.
      const spreads = await decodeKeyframes(source, Math.max(0, length - 1), ["-update", "1", output], options.signal);
      if (!spreads.length || !(await stat(output)).size) throw new Error("No thumbnail frame was decoded.");
      if ((spreads.at(-1) ?? 0) > flatSpread || length <= 1.5) return;
      candidates = true;
      const frames = await thumbnailCandidates(source, earlier, Math.max(0, length - thumbnailLookBack), options.signal).catch((error: unknown) => {
         if (options.signal?.aborted) throw error;
         return [];
      });
      // Without candidates, the flat last keyframe is still a better thumbnail than none.
      const chosen = frames[pickThumbnailFrame(frames.map((frame) => frame.spread))];
      if (chosen) await rename(chosen.file, output);
   };
   const fromStart = async () => {
      await runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            "-y",
            "-ss",
            String(Math.min(length * 0.2, 2)),
            "-threads",
            "2",
            "-i",
            source,
            "-map",
            "0:v:0",
            "-vf",
            "scale=480:-2",
            "-pix_fmt",
            "yuvj420p",
            "-filter_threads",
            "1",
            "-threads",
            "1",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-update",
            "1",
            output,
         ],
         { ...options, belowNormal: true }
      );
      if ((await stat(output)).size === 0) throw new Error("No thumbnail frame was decoded.");
   };
   try {
      if (length > 0) await fromKeyframes();
      else await fromStart();
   } catch (error) {
      if (options.signal?.aborted) throw error;
      // An incomplete index or unsupported keyframe skip must not leave a clip blank.
      await rm(output, { force: true });
      await fromStart();
   } finally {
      if (candidates) await rm(earlier, { recursive: true, force: true }).catch(() => undefined);
   }
}
export async function probe(path: string, options: Pick<MediaOptions, "signal" | "belowNormal"> = {}): Promise<MediaInfo> {
   const value: unknown = JSON.parse(await runMedia("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path], options));
   if (!value || typeof value !== "object") throw new Error("Couldn't read the video's metadata.");
   const result = value as ProbeResult;
   if (!Array.isArray(result.streams)) throw new Error("The file contains no readable media streams.");
   const video = result.streams.find((stream) => stream.codec_type === "video");
   let duration = Number(result.format?.duration);
   const durationFromPackets = !Number.isFinite(duration) || duration <= 0;
   if (video?.width && video.height && durationFromPackets) {
      // Streaming WebM files may omit Duration, or incorrectly declare zero.
      // Remux to the null output to measure timestamps without decoding frames.
      const progress = await runMedia("ffmpeg", [...ffmpegBase, "-i", path, "-map", "0:v:0", "-c", "copy", "-progress", "pipe:1", "-f", "null", "-"], {
         belowNormal: true,
         ...options,
      });
      duration = Math.max(0, ...Array.from(progress.matchAll(/^out_time_us=(\d+)$/gm), (match) => Number(match[1]) / 1e6));
   }
   if (!video || !Number.isFinite(duration) || duration <= 0 || !video.width || !video.height) throw new Error("The file contains no playable video.");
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

/** Frames in a hover strip: about one per second of footage, from 2 up to 48. */
export function keyframeStripFrames(duration: number): number {
   return Math.max(2, Math.min(48, Math.round(Number.isFinite(duration) ? duration : 0)));
}
/** Strips wrap into rows of this many frames, which keeps the image inside GPU texture limits. */
export function keyframeStripColumns(frames: number): number {
   return Math.min(frames, 8);
}

/**
 * One image with evenly spaced frames in a grid, for scrubbing a thumbnail on hover. Only
 * keyframes are read and decoded, so the cost follows the keyframe count, not the file size.
 * A position between keyframes shows the keyframe before it, which is the frame a seek would
 * land on first anyway.
 */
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
            "-skip_frame",
            "nokey",
            "-threads",
            "2",
            "-i",
            source,
            "-map",
            "0:v:0",
            "-an",
            // Each slot shows the keyframe at or before its start. Cloning the last keyframe
            // past the end fills the final slots, which would otherwise flush as black padding.
            "-vf",
            `tpad=stop_mode=clone:stop_duration=${Math.ceil(duration)},fps=${(frames / duration).toFixed(6)}:round=down,scale=-2:240:flags=bilinear,tile=${columns}x${Math.ceil(frames / columns)}`,
            "-frames:v",
            "1",
            "-q:v",
            "6",
            "-filter_threads",
            "1",
            // A long recording writes nothing until its single image is done. Progress lines show it
            // is still reading, so the stall timeout only catches an ffmpeg that has actually stopped.
            "-progress",
            "pipe:1",
            "-f",
            "image2",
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

/** The height and frame rate a shareable is encoded at. */
export interface ShareRung {
   height: number;
   frameRate: number;
}

/** Heights a shareable can take, tallest first: the clip's own up to 1080p, then 720p, 540p and 360p. */
export function shareHeights(height: number): number[] {
   const top = Math.max(2, Math.floor(Math.min(height, 1080) / 2) * 2);
   return [top, ...[720, 540, 360].filter((step) => step < top)];
}

/** The mean quantizer of a first pass, from x264's stats file, or undefined when it holds no frames. */
export function passQuantizer(stats: string): number | undefined {
   const values = Array.from(stats.matchAll(/ q:(\d+(?:\.\d+)?)/g), (match) => Number(match[1]));
   return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
}

/**
 * Where the first pass is measured: 720p at the clip's frame rate, up to 60 fps, or the clip's own
 * height when that's smaller.
 */
export function measuredRung(info: Pick<MediaInfo, "height" | "frameRate">): ShareRung {
   const heights = shareHeights(info.height);
   return { height: heights.find((height) => height <= 720) ?? heights[0]!, frameRate: Math.min(info.frameRate || 30, 60) };
}

// First-pass mean quantizers at the measured rung that mark each step, calibrated against VMAF on real
// recordings at 10 to 40 MB. Up to 29 there are bits to spare for the clip's full height. From 39 a
// smaller picture with fewer blocks looks better. From 44 even that breaks up in motion, and half the
// frames at twice the bits each look better than all of them smeared.
const tallerQuantizer = 29;
const smallerQuantizer = 39;
const halfRateQuantizer = 44;

/** The rung a shareable is encoded at, from the first pass's mean quantizer at `measuredRung`. */
export function chooseShareRung(info: Pick<MediaInfo, "height" | "frameRate">, quantizer: number): ShareRung {
   const measured = measuredRung(info);
   const heights = shareHeights(info.height);
   const index = heights.indexOf(measured.height);
   if (quantizer <= tallerQuantizer) return { ...measured, height: heights[0]! };
   if (quantizer <= smallerQuantizer) return measured;
   const smaller = heights[index + 1] ?? measured.height;
   if (quantizer <= halfRateQuantizer || measured.frameRate <= 40) return { ...measured, height: smaller };
   return { height: smaller, frameRate: measured.frameRate / 2 };
}

/** Threads one encode may use. 0 lets ffmpeg and x264 pick, which fills the machine. */
export interface EncodeOptions extends MediaOptions {
   threads?: number;
}

/**
 * Two-pass software encoding reserves audio/container overhead and never truncates the requested moment.
 * The first pass runs at `measuredRung`. Its mean quantizer says how hard the footage is for this budget,
 * and so which size and frame rate look best. When that's another rung, the first pass runs again there.
 */
export async function encodeShareable(
   source: string,
   output: string,
   passLog: string,
   info: MediaInfo,
   targetMB: number,
   options: EncodeOptions
): Promise<void> {
   const maximum = Math.floor(targetMB * 1_000_000);
   const audioRate = info.tracks.length ? Math.min(128000, Math.max(32000, Math.floor(((maximum * 8) / info.duration) * 0.12))) : 0;
   const videoRate = Math.floor(((maximum * 8) / info.duration) * 0.94 - audioRate - 8000);
   if (videoRate < 25000) throw new Error("That size limit is too small for the complete clip. Choose a larger limit.");
   const threads = String(Math.max(0, Math.floor(options.threads ?? 2)));
   const filterThreads = String(options.threads === 0 ? 4 : Math.max(1, Math.min(4, Math.floor((options.threads ?? 2) / 2))));
   const measured = measuredRung(info);
   const common = (rung: ShareRung) => [
      ...ffmpegBase,
      "-filter_threads",
      filterThreads,
      "-filter_complex_threads",
      "1",
      "-y",
      "-threads",
      threads,
      "-i",
      source,
      "-map",
      "0:v:0",
      "-vf",
      // The fps filter keeps the frames nearest each half-rate slot, where -r alone drifts by a frame.
      `scale=-2:${rung.height}:flags=lanczos${rung.frameRate < measured.frameRate ? `,fps=${rung.frameRate}` : ""}`,
      "-r",
      String(rung.frameRate),
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-threads",
      threads,
      "-pix_fmt",
      "yuv420p",
      "-b:v",
      String(videoRate),
      "-passlogfile",
      passLog,
      "-progress",
      "pipe:1",
   ];
   const firstPass = (rung: ShareRung, from: number, to: number) =>
      runMedia("ffmpeg", [...common(rung), "-pass", "1", "-an", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"], {
         ...options,
         belowNormal: true,
         duration: info.duration,
         onProgress: (fraction) => options.onProgress?.(from + fraction * (to - from)),
      });
   await firstPass(measured, 0, 0.3);
   const quantizer = passQuantizer(await readFile(`${passLog}-0.log`, "utf8").catch(() => ""));
   const rung = quantizer === undefined ? measured : chooseShareRung(info, quantizer);
   const again = rung.height !== measured.height || rung.frameRate !== measured.frameRate;
   if (again) await firstPass(rung, 0.3, 0.5);
   const start = again ? 0.5 : 0.3;
   const audio = audioRate ? ["-map", "0:a:0?", "-c:a", "aac", "-b:a", String(audioRate)] : ["-an"];
   await runMedia("ffmpeg", [...common(rung), "-pass", "2", ...audio, "-movflags", "+faststart", "-f", "mp4", output], {
      ...options,
      belowNormal: true,
      duration: info.duration,
      onProgress: (fraction) => options.onProgress?.(start + fraction * (0.95 - start)),
   });
}

/**
 * How loud each slice of the first audio track is, from 0 (silence, -60 dB or below) to 1 (full scale).
 * Measured at 8 kHz mono, which keeps the work small while leaving the shape of the moment intact.
 */
export async function loudnessEnvelope(path: string, duration: number, buckets = 240, options: Pick<MediaOptions, "signal"> = {}): Promise<number[]> {
   if (!(duration > 0)) return [];
   const samples = Math.max(1, Math.ceil((8000 * duration) / buckets));
   const output = await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         "-i",
         path,
         "-map",
         "0:a:0",
         "-vn",
         "-af",
         `aresample=8000,aformat=channel_layouts=mono,asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`,
         "-f",
         "null",
         "-",
      ],
      { ...options, belowNormal: true }
   );
   return Array.from(output.matchAll(/RMS_level=(-?[\d.]+|-inf)/g), (match) => {
      const level = match[1] === "-inf" ? -Infinity : Number(match[1]);
      return Number.isFinite(level) ? Math.min(1, Math.max(0, (level + 60) / 60)) : 0;
   });
}
