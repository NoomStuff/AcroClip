import { appendFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { z } from "zod";
import { listPackets, packetsDiffer } from "./clip-merge";
import { ffmpegBase, flags, mixTracks, runMedia } from "./media";
import type { MediaOptions } from "./media";

const epsilon = 0.0001;
const lengthSlack = 1;
/** How far before a copied span reading starts, so the demuxer can't land past its first keyframe. */
const copyPreroll = 1;
// Encoding a long stretch would turn a quick trim into a slow export during gameplay.
const maximumEncodedSeconds = 20;

export interface TrimStream {
   index: number;
   type: string;
   codec: string;
   pixelFormat: string;
   width: number;
   height: number;
   sampleAspectRatio: string;
   colorPrimaries: string;
   colorTransfer: string;
   colorSpace: string;
   colorRange: string;
   chromaLocation: string;
   fieldOrder: string;
   frameRate: number;
   rotation: number;
   timecode: boolean;
   sampleRate: number;
   channels: number;
   channelLayout: string;
   timeBase: number;
   startTime: number | undefined;
   attachedPicture: boolean;
   default: boolean;
   title: string;
}
export interface TrimSource {
   path: string;
   extension: string;
   duration: number;
   startOffset: number;
   streams: TrimStream[];
}
export interface PacketPoint {
   time: number;
   /** Position in decode order. */
   order: number;
   key: boolean;
   duration?: number;
}
/** Which of a clip's sources to keep, by stream index. */
export interface TrimSound {
   /** The tracks to mix into a new Master, which stays the first track. */
   master: readonly number[];
   /** The source tracks to copy after it. */
   kept: readonly number[];
}
interface TrimSpan {
   start: number;
   end: number;
   encode: boolean;
   readStart: number;
   /** Copies to the last packet. A recording can stop on a frame stamped at its very end that earlier frames decode from. */
   toEnd: boolean;
}
type TrimPlan =
   | {
        kind: "cut";
        start: number;
        end: number;
        spans: TrimSpan[];
        encodedSeconds: number;
        copiedChecks: number[];
        encodedChecks: number[];
        frameDuration: number;
        /** Seconds kept beyond the chosen range, when the cuts had to move out to keyframes. */
        extended: number;
     }
   | { kind: "unsupported"; reason: string };

const ratio = (value: string | undefined): number => {
   const [numerator, denominator] = (value ?? "").split("/").map(Number);
   return numerator && denominator ? numerator / denominator : 0;
};
const known = (value: string | undefined) => (value && value !== "unknown" && value !== "unspecified" ? value : "");
const streamSchema = z.object({
   index: z.number().int(),
   codec_type: z.string().optional(),
   codec_name: z.string().optional(),
   codec_tag_string: z.string().optional(),
   pix_fmt: z.string().optional(),
   width: z.number().optional(),
   height: z.number().optional(),
   sample_aspect_ratio: z.string().optional(),
   color_primaries: z.string().optional(),
   color_transfer: z.string().optional(),
   color_space: z.string().optional(),
   color_range: z.string().optional(),
   chroma_location: z.string().optional(),
   field_order: z.string().optional(),
   avg_frame_rate: z.string().optional(),
   r_frame_rate: z.string().optional(),
   sample_rate: z.string().optional(),
   channels: z.number().optional(),
   channel_layout: z.string().optional(),
   time_base: z.string().optional(),
   start_time: z.string().optional(),
   disposition: z.record(z.string(), z.number()).optional(),
   tags: z.record(z.string(), z.string()).optional(),
   side_data_list: z.array(z.object({ rotation: z.number().optional() }).passthrough()).optional(),
});
const probeSchema = z.object({
   format: z.object({ duration: z.string().optional(), start_time: z.string().optional() }).optional(),
   streams: z.array(streamSchema),
});

export async function probeTrimSource(path: string, signal?: AbortSignal): Promise<TrimSource> {
   const output = await runMedia("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path], signal ? { signal } : {});
   const result = probeSchema.parse(JSON.parse(output));
   const duration = Number(result.format?.duration);
   if (!Number.isFinite(duration) || duration <= 0) throw new Error("Couldn't read the clip's length.");
   const startOffset = Number(result.format?.start_time);
   return {
      path,
      extension: extname(path).toLowerCase(),
      duration,
      startOffset: Number.isFinite(startOffset) ? startOffset : 0,
      streams: result.streams.map((stream) => {
         const start = Number(stream.start_time);
         return {
            index: stream.index,
            type: stream.codec_type ?? "unknown",
            codec: stream.codec_name ?? "unknown",
            pixelFormat: stream.pix_fmt ?? "",
            width: stream.width ?? 0,
            height: stream.height ?? 0,
            sampleAspectRatio: stream.sample_aspect_ratio ?? "",
            colorPrimaries: known(stream.color_primaries),
            colorTransfer: known(stream.color_transfer),
            colorSpace: known(stream.color_space),
            colorRange: known(stream.color_range),
            chromaLocation: known(stream.chroma_location),
            fieldOrder: stream.field_order ?? "",
            frameRate: ratio(stream.avg_frame_rate) || ratio(stream.r_frame_rate),
            rotation: stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0,
            timecode: stream.codec_tag_string === "tmcd",
            sampleRate: Number(stream.sample_rate) || 0,
            channels: stream.channels ?? 0,
            channelLayout: stream.channel_layout ?? "",
            timeBase: ratio(stream.time_base),
            startTime: Number.isFinite(start) ? start : undefined,
            attachedPicture: stream.disposition?.["attached_pic"] === 1,
            default: stream.disposition?.["default"] === 1,
            title: stream.tags?.["title"] ?? stream.tags?.["name"] ?? "",
         };
      }),
   };
}
function trimVideo(source: TrimSource): TrimStream | undefined {
   return source.streams.find((stream) => stream.type === "video" && !stream.attachedPicture);
}
const audioStreams = (source: TrimSource) => source.streams.filter((stream) => stream.type === "audio");

const packetSchema = z.object({
   packets: z.array(z.object({ pts_time: z.string().optional(), duration_time: z.string().optional(), flags: z.string().optional() })),
});
export async function packetsAround(source: TrimSource, time: number, signal?: AbortSignal): Promise<PacketPoint[]> {
   const video = trimVideo(source);
   if (!video) return [];
   const begin = Math.max(0, time - 20);
   const output = await runMedia(
      "ffprobe",
      [
         ...flags("-v error -fflags +genpts -select_streams"),
         String(video.index),
         "-read_intervals",
         begin > 0 ? `${begin + source.startOffset}%+40` : "%+40",
         ...flags("-show_packets -show_entries packet=pts_time,duration_time,flags -of json"),
         source.path,
      ],
      signal ? { signal } : {}
   );
   return packetSchema
      .parse(JSON.parse(output))
      .packets.filter((packet) => packet.pts_time !== undefined)
      .map((packet, order) => ({
         time: Number(packet.pts_time) - source.startOffset,
         order,
         key: packet.flags?.includes("K") ?? false,
         ...(Number(packet.duration_time) > 0 ? { duration: Number(packet.duration_time) } : {}),
      }))
      .filter((packet) => Number.isFinite(packet.time))
      .sort((a, b) => a.time - b.time);
}

export function nearestFrame(points: readonly PacketPoint[], time: number, duration: number): number {
   if (Math.abs(time - duration) < epsilon) return duration;
   let nearest: number | undefined;
   for (const point of points) if (nearest === undefined || Math.abs(point.time - time) < Math.abs(nearest - time)) nearest = point.time;
   if (nearest === undefined) return Math.max(0, Math.min(time, duration));
   return time <= 0 ? Math.max(0, nearest) : nearest;
}

const outputContainers = new Set([".mp4", ".mov", ".m4v", ".mkv", ".webm"]);
const isMp4Container = (extension: string) => [".mp4", ".mov", ".m4v"].includes(extension);
const losslessAudio = (codec: string) => ["flac", "alac", "wavpack", "truehd", "mlp"].includes(codec) || codec.startsWith("pcm_");
// The bundled FFmpeg only encodes H.264, and RGB H.264 would need libx264rgb.
const encodable = (video: TrimStream) => video.codec === "h264" && !video.pixelFormat.startsWith("gbr");
/** Whether frames shown before the keyframe at `time` decode after it, so nothing encoded can be joined in front of it. */
const opensGroup = (packets: readonly PacketPoint[], time: number) => {
   const index = packets.findIndex((packet) => packet.key && Math.abs(packet.time - time) < epsilon);
   return index > 0 && packets[index - 1]!.order > packets[index]!.order;
};
const interlaced = (video: TrimStream) => !!video.fieldOrder && !["unknown", "progressive"].includes(video.fieldOrder);

/**
 * Times a copy can stop at without dropping a frame that a kept frame decodes from, oldest first.
 * These sit a few frames apart, or on every frame of a stream that shows frames in decode order.
 */
function cleanEnds(packets: readonly PacketPoint[]): number[] {
   const laterOrder = new Array<number>(packets.length + 1).fill(Number.POSITIVE_INFINITY);
   for (let index = packets.length - 1; index >= 0; index--) laterOrder[index] = Math.min(laterOrder[index + 1]!, packets[index]!.order);
   const startsOnKey = packets.some((packet) => packet.key && packet.order === laterOrder[0]);
   const ends: number[] = [];
   let earlierOrder = Number.NEGATIVE_INFINITY;
   for (const [index, packet] of packets.entries()) {
      if ((index > 0 || startsOnKey) && earlierOrder < laterOrder[index]!) ends.push(packet.time);
      earlierOrder = Math.max(earlierOrder, packet.order);
   }
   return ends;
}

/** Why a trim would lose or break something in this file, whatever part is kept. */
export function untrimmable(source: TrimSource): string | undefined {
   if (!outputContainers.has(source.extension))
      return `AcroClip can't trim ${source.extension.slice(1).toUpperCase()} files yet. Open it in a video editor to trim it.`;
   const video = trimVideo(source);
   if (!video) return "This clip has no video to trim.";
   if (source.streams.some((stream) => stream.type !== "audio" && stream !== video && !stream.timecode))
      return "This clip has subtitles, cover art or data tracks that a trim would lose. Trim it in a video editor to keep them.";
   if (audioStreams(source).some((stream) => losslessAudio(stream.codec)))
      return "This clip's lossless audio can't be trimmed in AcroClip. Trim it in a video editor instead.";
   return undefined;
}

export function planTrim(
   source: TrimSource,
   requestedStart: number,
   requestedEnd: number,
   startPackets: readonly PacketPoint[],
   endPackets: readonly PacketPoint[]
): TrimPlan {
   const unsupported = (reason: string): TrimPlan => ({ kind: "unsupported", reason });
   // The player measures a clip's length its own way, so a handle a little past the end is still the end.
   const start = requestedStart < 0 && requestedStart > -lengthSlack ? 0 : requestedStart;
   const end = requestedEnd > source.duration && requestedEnd - source.duration <= lengthSlack ? source.duration : requestedEnd;
   if (start < 0 || end > source.duration + epsilon) return unsupported("The clip's length changed since it opened. Open it again, then trim.");
   if (end - start < 0.05) return unsupported("Keep at least a tenth of a second of the clip.");
   if (start < epsilon && Math.abs(end - source.duration) < epsilon) return unsupported("Move a handle to choose what to keep.");
   const problem = untrimmable(source);
   if (problem) return unsupported(problem);
   const video = trimVideo(source)!;
   if (!startPackets.length || !endPackets.length) return unsupported("This clip has no readable frames near the cuts.");
   const snappedStart = nearestFrame(startPackets, start, source.duration);
   const snappedEnd = Math.min(source.duration, nearestFrame(endPackets, end, source.duration));
   if (snappedEnd - snappedStart < 0.001) return unsupported("The part to keep is shorter than one frame. Move the handles further apart.");
   const nextKey = startPackets.find((packet) => packet.key && packet.time >= snappedStart - epsilon)?.time;
   const copyStart = Math.max(snappedStart, nextKey ?? snappedEnd);
   const atEnd = Math.abs(snappedEnd - source.duration) < epsilon;
   const ends = cleanEnds(endPackets);
   const copyEnd = Math.min(snappedEnd, atEnd ? source.duration : (ends.findLast((time) => time <= snappedEnd + epsilon) ?? snappedStart));
   let spans: Pick<TrimSpan, "start" | "end" | "encode">[] = [];
   if ([...startPackets, ...endPackets].every((packet) => packet.key)) spans.push({ start: snappedStart, end: snappedEnd, encode: false });
   else if (copyEnd <= copyStart + epsilon) spans.push({ start: snappedStart, end: snappedEnd, encode: true });
   else {
      if (copyStart > snappedStart + epsilon) spans.push({ start: snappedStart, end: copyStart, encode: true });
      spans.push({ start: copyStart, end: copyEnd, encode: false });
      if (copyEnd < snappedEnd - epsilon) spans.push({ start: copyEnd, end: snappedEnd, encode: true });
   }
   let encodedSeconds = spans.filter((span) => span.encode).reduce((sum, span) => sum + span.end - span.start, 0);
   let extended = 0;
   if (encodedSeconds > epsilon && (!encodable(video) || (spans.length > 1 && spans[0]!.encode && opensGroup(startPackets, copyStart)))) {
      // Without a matching encoder, widen to the nearest cuts that copy cleanly, so no chosen frame is lost.
      const keyStart = startPackets.filter((packet) => packet.key && packet.time <= snappedStart + epsilon).at(-1)?.time;
      const keyEnd = atEnd ? source.duration : ends.find((time) => time >= snappedEnd - epsilon);
      if (keyStart === undefined || keyEnd === undefined)
         return unsupported("This clip has too few keyframes for a quick trim. Trim it in a video editor instead.");
      spans = [{ start: keyStart, end: keyEnd, encode: false }];
      extended = snappedStart - keyStart + (keyEnd - snappedEnd);
      encodedSeconds = 0;
   }
   if (encodedSeconds > maximumEncodedSeconds) return unsupported("This clip has too few keyframes for a quick trim. Trim it in a video editor instead.");
   const points = [...startPackets, ...endPackets].sort((a, b) => a.time - b.time);
   const toEnd = (span: (typeof spans)[number]) => !span.encode && Math.abs(span.end - source.duration) < epsilon;
   const inside = (span: (typeof spans)[number]) => [
      ...new Set(points.filter((point) => point.time >= span.start - epsilon && (toEnd(span) || point.time < span.end - epsilon)).map((point) => point.time)),
   ];
   let frameDuration = 0;
   for (const [index, point] of points.entries())
      frameDuration = Math.max(frameDuration, point.duration ?? 0, Math.max(0, (points[index + 1]?.time ?? point.time) - point.time));
   return {
      kind: "cut",
      start: spans[0]!.start,
      end: spans.at(-1)!.end,
      extended,
      spans: spans.map((span) => ({
         ...span,
         toEnd: toEnd(span),
         readStart: Math.max(0, (points.findLast((point) => point.key && point.time <= span.start + epsilon)?.time ?? 0) - (span.encode ? 0 : copyPreroll)),
      })),
      encodedSeconds,
      copiedChecks: [
         ...new Set(
            spans
               .filter((span) => !span.encode)
               .flatMap((span) => {
                  const frames = inside(span);
                  return [...frames.slice(0, 2), ...frames.slice(-2)];
               })
         ),
      ],
      encodedChecks: [
         ...new Set(
            spans
               .filter((span) => span.encode)
               .flatMap((span) => {
                  const frames = inside(span);
                  return frames.length ? [frames[0]!, frames.at(-1)!] : [];
               })
         ),
      ],
      frameDuration,
   };
}

function colorArguments(video: TrimStream): string[] {
   const args: string[] = [];
   for (const [flag, value] of [
      ["-color_primaries", video.colorPrimaries],
      ["-color_trc", video.colorTransfer],
      ["-colorspace", video.colorSpace],
      ["-color_range", video.colorRange],
      ["-chroma_sample_location", video.chromaLocation],
   ] as const)
      if (value) args.push(flag, flag === "-colorspace" && value === "gbr" ? "rgb" : value);
   return args;
}
function encoderArguments(video: TrimStream, { maxBitrate, threads = 2 }: TrimOptions): string[] {
   return [
      // Few frames are encoded, so speed is worth their extra bits, unless a size limit needs those.
      ...flags(maxBitrate ? "-c:v libx264 -preset fast -crf 17" : "-c:v libx264 -preset veryfast -crf 16"),
      ...(maxBitrate ? ["-maxrate", String(Math.round(maxBitrate)), "-bufsize", String(Math.round(maxBitrate * 2))] : []),
      "-x264-params",
      ["open-gop=0", "repeat-headers=1", ...(interlaced(video) ? ["interlaced=1", ["bb", "tb"].includes(video.fieldOrder) ? "bff=1" : "tff=1"] : [])].join(":"),
      "-threads",
      String(threads),
      "-pix_fmt",
      video.pixelFormat,
      // The encoder takes its colors from the decoded frames, which match the copied ones even when the container names others.
      ...flags("-fps_mode passthrough -enc_time_base 1:90000"),
   ];
}
/** Keeps the packet that crosses the start and the one before it, which primes the decoder. */
const dropBeforeStart = "noise=drop='lte((pts+2*duration)*tb,0)'";
const dropOutside = (start: number, end?: number) => `noise=drop='lt(pts*tb,${start})${end === undefined ? "" : `+gte(pts*tb,${end})`}'`;
/** FFmpeg needs ten packets to recognize MPEG-TS, and a few dark frames encode to fewer. Players skip these empty ones. */
const emptyPackets = Buffer.alloc(188 * 10, Buffer.concat([Buffer.from([0x47, 0x1f, 0xff, 0x10]), Buffer.alloc(184, 0xff)]));
const concatList = (paths: string[], durations: number[]) =>
   `ffconcat version 1.0\n${paths.map((path, index) => `file '${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'\nduration ${durations[index]!}`).join("\n")}\n`;

interface TrimOptions extends Pick<MediaOptions, "signal"> {
   onProgress?: (fraction: number) => void;
   /** Leaves sources out. Without it every audio track is copied. */
   sound?: TrimSound | undefined;
   /** Caps the bitrate of re-encoded frames, in bits per second, so a size-limited file stays near its limit. */
   maxBitrate?: number;
   /** Encoder threads, or 0 for every processor. The default leaves a game and the recorder their CPU share. */
   threads?: number;
}
interface WrittenTrack {
   stream: TrimStream;
   /** The tracks to mix, when it isn't a copy of `stream`. */
   mix?: readonly number[];
   /** A Master made from other tracks, so nothing about it can be copied from the clip's own. */
   rebuilt?: boolean;
}
/** The audio tracks a trim writes, described as they should come out. */
function writtenAudio(source: TrimSource, sound: TrimSound | undefined, start = 0): WrittenTrack[] {
   const audio = audioStreams(source);
   if (!sound) return audio.map((stream) => ({ stream }));
   const byIndex = (index: number) => {
      const stream = audio.find((entry) => entry.index === index);
      if (!stream) throw new Error("The clip's audio tracks changed since it opened. Open it again, then trim.");
      return stream;
   };
   const master = { default: audio[0]!.default, title: "Master" };
   const [only, ...more] = sound.master;
   if (only === undefined) throw new Error("Keep at least one audio track.");
   return [
      more.length
         ? { stream: { ...audio[0]!, ...master, startTime: source.startOffset + start }, mix: sound.master, rebuilt: true }
         : { stream: { ...byIndex(only), ...master }, rebuilt: true },
      ...sound.kept.map((index) => ({ stream: byIndex(index) })),
   ];
}
/** Maps and names the audio tracks of `input`. The recorder gives each of them 160 kbps. */
function audioArguments(written: readonly WrittenTrack[], input: number, copyFilter?: string): string[] {
   const mix = written.find((track) => track.mix);
   const { sampleRate = 48000, channels = 2, channelLayout = "" } = mix?.stream ?? {};
   const format = `aformat=sample_rates=${sampleRate}:channel_layouts=${channelLayout || (channels === 1 ? "mono" : "stereo")}`;
   return [
      ...(mix?.mix ? ["-filter_complex", `${mixTracks(mix.mix, { input })};[mix]${format}[master]`] : []),
      ...written.flatMap((track) => ["-map", track.mix ? "[master]" : `${input}:${track.stream.index}`]),
      "-c",
      "copy",
      ...written.flatMap(({ stream, mix, rebuilt }, ordinal) => [
         ...(mix ? [`-c:a:${ordinal}`, "aac", `-b:a:${ordinal}`, "160k"] : copyFilter ? [`-bsf:a:${ordinal}`, copyFilter] : []),
         // MP4 reads a track's name as "name" but writes it from "title", so names need restating.
         ...(stream.title ? [`-metadata:s:a:${ordinal}`, `title=${stream.title}`] : []),
         ...(rebuilt ? [`-disposition:a:${ordinal}`, stream.default ? "default" : "0"] : []),
      ]),
   ];
}
/** Custom keys, like the clip's own "acroclip" tag, only survive as QuickTime metadata. */
const mp4Arguments = (video: TrimStream) => [
   ...flags("-movflags +faststart+use_metadata_tags -write_tmcd 0"),
   ...(video.codec === "hevc" ? ["-tag:v", "hvc1"] : []),
];

/** Writes the whole clip with only the sources in `sound`. Every frame and kept source is copied as it is. */
export async function writeSound(
   source: TrimSource,
   sound: TrimSound,
   output: string,
   options: Pick<TrimOptions, "signal" | "onProgress"> = {}
): Promise<void> {
   const video = trimVideo(source)!;
   const written = writtenAudio(source, sound);
   await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         "-i",
         source.path,
         "-map",
         `0:${video.index}`,
         ...audioArguments(written, 0),
         "-map_metadata",
         "0",
         "-map_metadata:s:v:0",
         `0:s:${video.index}`,
         "-disposition:v:0",
         video.default ? "default" : "0",
         // At the usual 1 ms, MP4 rounds where each track starts and moves them apart.
         ...(isMp4Container(source.extension) ? [...mp4Arguments(video), ...flags("-movie_timescale 48000")] : ["-avoid_negative_ts", "disabled"]),
         ...flags("-progress pipe:1"),
         output,
      ],
      { ...options, belowNormal: true, duration: source.duration, onProgress: (fraction) => options.onProgress?.(Math.min(0.9, fraction)) }
   );
   options.signal?.throwIfAborted();
   options.onProgress?.(0.92);
   const result = await verifyStructure(source, output, { start: 0, end: source.duration, frameDuration: 0 }, written, options.signal);
   const copies = [
      { from: video.index, to: trimVideo(result)!.index },
      ...written.flatMap(({ stream, mix }, ordinal) => (mix ? [] : [{ from: stream.index, to: audioStreams(result)[ordinal]!.index }])),
   ];
   const listing = (path: string, streams: number[]) => listPackets(path, options.signal ? { signal: options.signal } : {}, streams);
   const before = await listing(
      source.path,
      copies.map((copy) => copy.from)
   );
   const after = await listing(
      output,
      copies.map((copy) => copy.to)
   );
   if (packetsDiffer(before, after)) throw new Error("The clip came out different from the original, so it was left as it is.");
   options.onProgress?.(0.98);
}

export async function writeTrim(
   source: TrimSource,
   plan: Extract<TrimPlan, { kind: "cut" }>,
   output: string,
   work: string,
   options: TrimOptions = {}
): Promise<void> {
   const video = trimVideo(source)!;
   const written = writtenAudio(source, options.sound, plan.start);
   const duration = plan.end - plan.start;
   const segmentType = video.codec === "h264" || video.codec === "hevc" ? ".ts" : ".mkv";
   // FFmpeg only adds H.264 parameter sets in front of IDR frames, and a copy can start at another kind of keyframe.
   const keyframeHeaders = video.codec === "h264" ? "h264_mp4toannexb,dump_extra=freq=keyframe," : "";
   const weight = (span: TrimSpan) => (span.end - span.start) * (span.encode ? 4 : 1);
   const total = plan.spans.reduce((sum, span) => sum + weight(span), duration) * 1.1;
   const done = plan.spans.map(() => 0);
   const report = () => options.onProgress?.(Math.min(0.9, done.reduce((sum, value) => sum + value, 0) / total));
   // The spans are independent, so the copied middle streams while the short encoded edges run beside it.
   const segments = await together(
      plan.spans.map((span, index) => async (signal) => {
         const path = join(work, `part-${index}${segmentType}`);
         const absoluteStart = span.start + source.startOffset;
         const absoluteEnd = span.end + source.startOffset;
         const args = [
            ...ffmpegBase,
            ...flags("-copyts -fflags +genpts"),
            ...(span.readStart > 0 ? ["-ss", String(span.readStart)] : []),
            "-t",
            String(span.end - span.readStart + 2),
            "-noautorotate",
            "-i",
            source.path,
            "-map",
            `0:${video.index}`,
            "-an",
         ];
         if (span.encode)
            args.push(
               "-vf",
               `trim=start=${absoluteStart - epsilon}:end=${absoluteEnd - epsilon},setpts=PTS-round(${absoluteStart}/TB)`,
               ...encoderArguments(video, options),
               "-t",
               String(span.end - span.start)
            );
         else
            args.push(
               ...flags("-c:v copy -bsf:v"),
               `${keyframeHeaders}${dropOutside(absoluteStart - epsilon, span.toEnd ? undefined : absoluteEnd - epsilon)},setts=pts=PTS-${absoluteStart}/TB:dts=DTS-${absoluteStart}/TB`,
               "-t",
               String(absoluteEnd)
            );
         args.push("-avoid_negative_ts", segmentType === ".ts" ? "make_zero" : "disabled");
         if (segmentType === ".ts") args.push("-mpegts_flags", "+resend_headers", "-f", "mpegts");
         args.push("-progress", "pipe:1", path);
         await runMedia("ffmpeg", args, {
            signal,
            belowNormal: true,
            duration: span.end - span.start,
            onProgress: (fraction) => {
               done[index] = weight(span) * fraction;
               report();
            },
         });
         // FFmpeg succeeds even when nothing passed the trim. Name the problem before the join hides it.
         if (!((await stat(path).catch(() => null))?.size ?? 0))
            throw new Error("One of the cuts landed between frames. Move the handle a little and try again.");
         if (segmentType === ".ts") await appendFile(path, emptyPackets);
         done[index] = weight(span);
         return path;
      }),
      options.signal
   );
   options.signal?.throwIfAborted();
   const list = join(work, "parts.ffconcat");
   await writeFile(
      list,
      concatList(
         segments,
         plan.spans.map((span) => span.end - span.start)
      )
   );
   const audioPreroll = Math.max(0, plan.start - copyPreroll);
   const mp4 = isMp4Container(source.extension);
   const args = [
      ...ffmpegBase,
      ...flags("-f concat -safe 0"),
      ...(video.rotation ? ["-display_rotation:v:0", String(video.rotation)] : []),
      "-i",
      list,
      ...(audioPreroll > 0 ? ["-ss", String(audioPreroll)] : []),
      "-itsoffset",
      String(-(plan.start - audioPreroll)),
      "-i",
      source.path,
      "-map",
      "0:v:0",
      // Players that ignore edit lists would play any audio stored from before the cut, and it would travel along when the clip is shared.
      ...audioArguments(written, 1, mp4 ? dropBeforeStart : dropOutside(0, duration)),
      ...flags("-map_metadata 1 -map_metadata:s:v:0"),
      `1:s:${video.index}`,
      "-disposition:v:0",
      video.default ? "default" : "0",
      "-t",
      String(duration),
      ...(mp4 ? mp4Arguments(video) : ["-avoid_negative_ts", "disabled"]),
      ...colorArguments(video),
      ...aspectArguments(video),
      "-progress",
      "pipe:1",
      output,
   ];
   const joined = done.reduce((sum, value) => sum + value, 0);
   await runMedia("ffmpeg", args, {
      ...options,
      belowNormal: true,
      duration,
      onProgress: (fraction) => options.onProgress?.(Math.min(0.9, (joined + duration * fraction) / total)),
   });
   options.signal?.throwIfAborted();
   options.onProgress?.(0.92);
   const result = await verifyStructure(source, output, plan, written, options.signal);
   await verifyFrames(source, result, plan, options.signal);
   options.onProgress?.(0.98);
}
/** Runs the tasks side by side. The first failure stops the rest, and is passed on once every task has exited. */
async function together<T>(tasks: ((signal: AbortSignal) => Promise<T>)[], signal?: AbortSignal): Promise<T[]> {
   const stop = new AbortController();
   const relay = () => stop.abort();
   signal?.addEventListener("abort", relay, { once: true });
   if (signal?.aborted) relay();
   let failure: { error: unknown } | undefined;
   try {
      const results = await Promise.allSettled(
         tasks.map((task) =>
            task(stop.signal).catch((error: unknown) => {
               failure ??= { error };
               stop.abort();
               throw error;
            })
         )
      );
      if (failure) throw failure.error;
      return results.map((result) => (result as PromiseFulfilledResult<T>).value);
   } finally {
      signal?.removeEventListener("abort", relay);
   }
}
function aspectArguments(video: TrimStream): string[] {
   const match = /^(\d+):(\d+)$/.exec(video.sampleAspectRatio);
   if (!match || !["h264", "hevc"].includes(video.codec) || match[1] === "0" || (match[1] === "1" && match[2] === "1")) return [];
   return ["-bsf:v:0", `${video.codec}_metadata=sample_aspect_ratio=${match[1]}/${match[2]}`];
}

const audioPacketDuration = (stream: TrimStream) =>
   (stream.codec === "aac" ? 1024 : stream.codec === "mp3" ? 1152 : ["ac3", "eac3"].includes(stream.codec) ? 1536 : stream.codec === "opus" ? 960 : 2048) /
   (stream.sampleRate || 48000);

async function verifyStructure(
   source: TrimSource,
   output: string,
   plan: Pick<Extract<TrimPlan, { kind: "cut" }>, "start" | "end" | "frameDuration">,
   written: readonly WrittenTrack[],
   signal?: AbortSignal
): Promise<TrimSource> {
   const fail = (what: string): never => {
      throw new Error(`The trimmed clip ${what}. The original is safe.`);
   };
   const result = await probeTrimSource(output, signal);
   const before = [trimVideo(source)!, ...written.map((track) => track.stream)];
   const after = [trimVideo(result), ...audioStreams(result)];
   if (after.some((stream) => !stream) || result.streams.length !== before.length) fail("didn't keep every track");
   for (const [index, original] of before.entries()) {
      const copy = after[index]!;
      if (original.codec !== copy.codec) fail("changed format");
      if (original.type === "video") {
         if (
            original.width !== copy.width ||
            original.height !== copy.height ||
            original.pixelFormat !== copy.pixelFormat ||
            original.rotation !== copy.rotation
         )
            fail("changed the video format");
         for (const key of ["colorPrimaries", "colorTransfer", "colorSpace", "colorRange"] as const)
            if (original[key] && original[key] !== copy[key]) fail("changed the video colors");
      } else {
         if (original.sampleRate !== copy.sampleRate || original.channels !== copy.channels) fail("changed the audio format");
         if (original.title && original.title !== copy.title) fail("lost an audio track name");
         if (original.startTime !== undefined && copy.startTime !== undefined) {
            const expected = Math.max(0, original.startTime - source.startOffset - plan.start);
            const actual = Math.max(0, copy.startTime - result.startOffset);
            if (
               expected < plan.end - plan.start &&
               Math.abs(expected - actual) > Math.max(audioPacketDuration(original), original.timeBase, copy.timeBase) * 2 + 0.0001
            )
               fail("moved the audio out of sync");
         }
      }
   }
   const video = trimVideo(source)!;
   const packet = Math.max(0, ...audioStreams(source).map(audioPacketDuration));
   const tolerance = Math.max((plan.frameDuration || (video.frameRate ? 1 / video.frameRate : 0)) * 2, packet * 2) + 0.002;
   if (Math.abs(result.duration - (plan.end - plan.start)) > tolerance) fail("doesn't have the chosen length");
   return result;
}

async function verifyFrames(source: TrimSource, output: TrimSource, plan: Extract<TrimPlan, { kind: "cut" }>, signal?: AbortSignal): Promise<void> {
   const checks = [
      ...plan.copiedChecks.map((time) => ({ time, encoded: false })),
      ...plan.encodedChecks.filter((time) => !plan.copiedChecks.includes(time)).map((time) => ({ time, encoded: true })),
   ].sort((a, b) => a.time - b.time);
   const groups: (typeof checks)[] = [];
   for (const check of checks) {
      const group = groups.at(-1);
      if (group && group.length < 8 && check.time - group[0]!.time <= 10) group.push(check);
      else groups.push([check]);
   }
   await together(
      groups.map((group) => (stop) => verifyFrameGroup(source, output, plan.start, group, stop)),
      signal
   );
}
async function verifyFrameGroup(source: TrimSource, output: TrimSource, start: number, checks: { time: number; encoded: boolean }[], signal?: AbortSignal) {
   const failure = (encoded: boolean) =>
      new Error(
         encoded
            ? "The trimmed clip didn't match the original at a cut. The original is safe."
            : "A cut came out wrong, so the trim was dropped. The original is safe."
      );
   const args = ["-v", "error", "-copyts", "-filter_complex_threads", "1"];
   const input = (path: string, time: number) => {
      const seek = Math.max(0, time - 0.5);
      args.push(...(seek > 0 ? ["-ss", String(seek)] : []), "-noautorotate", "-reinit_filter", "0", "-i", path);
   };
   input(source.path, checks[0]!.time + source.startOffset);
   input(output.path, checks[0]!.time - start + output.startOffset);
   const graph = [
      `[0:V:0]format=pix_fmts=${trimVideo(source)!.pixelFormat},split=${checks.length}${checks.map((_, index) => `[s${index}]`).join("")}`,
      `[1:V:0]format=pix_fmts=${trimVideo(output)!.pixelFormat},split=${checks.length}${checks.map((_, index) => `[o${index}]`).join("")}`,
   ];
   const maps: string[] = [];
   const pairs: { source: number; output: number }[] = [];
   const encoded: number[] = [];
   let streams = 0;
   const map = (label: string) => {
      maps.push("-map", `[${label}]`);
      return streams++;
   };
   const frame = (label: string, time: number, target: string) =>
      graph.push(`[${label}]trim=start=${Math.max(0, time - 0.0011)},trim=end_frame=1,setpts=PTS-STARTPTS[${target}]`);
   for (const [index, check] of checks.entries()) {
      frame(`s${index}`, check.time + source.startOffset, `a${index}`);
      frame(`o${index}`, check.time - start + output.startOffset, `b${index}`);
      if (check.encoded) {
         graph.push(`[a${index}][b${index}]ssim,metadata=mode=select:key=lavfi.ssim.All:value=0.9:function=expr:expr='gte(VALUE1,VALUE2)'[q${index}]`);
         encoded.push(map(`q${index}`));
      } else pairs.push({ source: map(`a${index}`), output: map(`b${index}`) });
   }
   // PNG is the release build's lossless image encoder, so equal frames hash equally.
   const result = await runMedia(
      "ffmpeg",
      [
         ...args,
         "-filter_complex",
         graph.join(";"),
         ...maps,
         "-an",
         "-fps_mode",
         "passthrough",
         "-c:v",
         "png",
         "-compression_level",
         "0",
         "-pix_fmt",
         "rgb48be",
         "-f",
         "framemd5",
         "-",
      ],
      { belowNormal: true, ...(signal ? { signal } : {}) }
   ).catch((error: unknown) => {
      if (error instanceof Error && /Could not open encoder before EOF|received no packets|Nothing was written/.test(error.message))
         throw failure(encoded.length > 0);
      throw error;
   });
   const hashes = new Map<number, string>();
   for (const line of result.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const fields = line.split(",").map((field) => field.trim());
      const index = Number(fields[0]);
      if (fields.length !== 6 || !Number.isInteger(index) || index < 0 || index >= streams || !/^[a-f0-9]{32}$/i.test(fields[5]!) || hashes.has(index))
         throw failure(false);
      hashes.set(index, fields[5]!);
   }
   for (const pair of pairs) if (!hashes.has(pair.source) || hashes.get(pair.source) !== hashes.get(pair.output)) throw failure(false);
   if (encoded.some((index) => !hashes.has(index))) throw failure(true);
}
