import { rm, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { ffmpegBase, flags, probe, runMedia } from "./media";
import type { MediaInfo, MediaOptions } from "./media";

// Overlapping clips are stream copies of one encoder output, so shared packets match byte for byte.
interface ListedPacket {
   dts: number;
   duration: number;
   size: number;
   hash: string;
}
interface ListedStream {
   index: number;
   kind: string;
   timeBase: number;
   description: string;
   packets: ListedPacket[];
}
interface PacketListing {
   streams: ListedStream[];
}
interface ExpectedPacket {
   time: number;
   size: number;
   /** Missing when joining rewrites the packet's headers. */
   hash?: string;
}
type MergePlan =
   | { kind: "contained" }
   | {
        kind: "join";
        offset: number;
        cuts: number[];
        olderCounts: number[];
        expected: ExpectedPacket[][];
        duration: number;
     }
   | { kind: "refuse"; reason: string };

export function parsePacketListing(text: string): PacketListing {
   const headers = new Map<number, string[]>();
   const timeBases = new Map<number, number>();
   const kinds = new Map<number, string>();
   const packets = new Map<number, ListedPacket[]>();
   for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("#")) {
         const header = /^#(extradata|tb|media_type|codec_id|dimensions|sar|sample_rate|channel_layout_name) (\d+)[:,]\s*(.*)$/.exec(line);
         if (!header) continue;
         const index = Number(header[2]);
         const value = header[3]!.replace(/\s+/g, " ").trim();
         headers.set(index, [...(headers.get(index) ?? []), `${header[1]}=${value}`]);
         if (header[1] === "media_type") kinds.set(index, value);
         if (header[1] === "tb") {
            const [num, den] = value.split("/").map(Number);
            if (!num || !den) throw new Error("The clip's timestamps couldn't be read.");
            timeBases.set(index, num / den);
         }
         continue;
      }
      const fields = line.split(",").map((field) => field.trim());
      const [index, dts, , duration, size, hash] = fields;
      if (hash === undefined || !/^[\da-f]{32}$/.test(hash)) throw new Error("The clip's packet listing is unreadable.");
      const stream = Number(index);
      const list = packets.get(stream) ?? [];
      list.push({ dts: Number(dts), duration: Number(duration), size: Number(size), hash });
      packets.set(stream, list);
   }
   const indexes = [...new Set([...timeBases.keys(), ...packets.keys()])].sort((a, b) => a - b);
   return {
      streams: indexes.map((index) => {
         const timeBase = timeBases.get(index);
         if (!timeBase) throw new Error("The clip's timestamps couldn't be read.");
         return {
            index,
            kind: kinds.get(index) ?? "unknown",
            timeBase,
            description: (headers.get(index) ?? []).join(" "),
            packets: packets.get(index) ?? [],
         };
      }),
   };
}

const seconds = (stream: ListedStream, packet: ListedPacket) => packet.dts * stream.timeBase;
// Both clips rescale one session clock into each stream's time base, so timestamps can differ by a rounding tick.
const tolerance = (stream: ListedStream) => Math.max(stream.timeBase * 1.5, 0.0005);
const trackLabel = (stream: ListedStream) => `${stream.kind} track ${stream.index}`;
const milliseconds = (time: number) => `${(time * 1000).toFixed(2)} ms`;

function nearest(stream: ListedStream, time: number): number {
   let low = 0,
      high = stream.packets.length - 1;
   while (low < high) {
      const middle = (low + high) >> 1;
      if (seconds(stream, stream.packets[middle]!) < time) low = middle + 1;
      else high = middle;
   }
   if (low > 0 && Math.abs(seconds(stream, stream.packets[low - 1]!) - time) <= Math.abs(seconds(stream, stream.packets[low]!) - time)) return low - 1;
   return low;
}

// extends: inner continues past outer's end. inside: inner lies wholly within outer.
function align(outer: PacketListing, inner: PacketListing, offset: number, mode: "extends" | "inside"): number[] | string {
   const misaligned = (stream: ListedStream, difference: number) =>
      `The clips' tracks don't line up: ${trackLabel(stream)} is ${milliseconds(difference)} off.`;
   const cuts: number[] = [];
   for (const [position, innerStream] of inner.streams.entries()) {
      const outerStream = outer.streams[position]!;
      const outerPackets = outerStream.packets,
         innerPackets = innerStream.packets;
      if (!innerPackets.length || !outerPackets.length) return "A clip has an empty track.";
      const outerEnd = seconds(outerStream, outerPackets.at(-1)!);
      const limit = tolerance(outerStream);
      const first = seconds(innerStream, innerPackets[0]!) + offset;
      if (mode === "extends" && first > outerEnd + limit) {
         // Accept only an exact continuation of the older clip, never a gap.
         const last = outerPackets.at(-1)!;
         if (Math.abs(first - (outerEnd + last.duration * outerStream.timeBase)) > limit) return "The clips leave a gap between them.";
         cuts.push(outerPackets.length);
         continue;
      }
      const start = nearest(outerStream, first);
      const startDifference = seconds(outerStream, outerPackets[start]!) - first;
      if (Math.abs(startDifference) > limit) return misaligned(outerStream, startDifference);
      const shared = mode === "extends" ? outerPackets.length - start : innerPackets.length;
      if (mode === "extends" ? innerPackets.length < shared : outerPackets.length - start < shared) return "The clips' shared footage is incomplete.";
      for (let step = 0; step < shared; step++) {
         const innerPacket = innerPackets[step]!,
            outerPacket = outerPackets[start + step]!;
         if (innerPacket.hash !== outerPacket.hash || innerPacket.size !== outerPacket.size)
            return `The clips' shared footage is different: ${trackLabel(outerStream)}, packet ${step} of ${shared}.`;
         const difference = seconds(outerStream, outerPacket) - seconds(innerStream, innerPacket) - offset;
         if (Math.abs(difference) > limit) return misaligned(outerStream, difference);
      }
      cuts.push(start);
   }
   return cuts;
}

function sameFormat(a: PacketListing, b: PacketListing): boolean {
   return a.streams.length === b.streams.length && a.streams.every((stream, index) => stream.description === b.streams[index]!.description);
}

export function planMerge(older: PacketListing, newer: PacketListing): MergePlan {
   if (!sameFormat(older, newer)) return { kind: "refuse", reason: "The clips were recorded with different settings." };
   const video = older.streams.findIndex((stream) => stream.kind === "video");
   if (video < 0) return { kind: "refuse", reason: "The clips have no video track." };
   const olderVideo = older.streams[video]!,
      newerVideo = newer.streams[video]!;
   const first = newerVideo.packets[0];
   if (!first || !olderVideo.packets.length) return { kind: "refuse", reason: "A clip has no video." };
   const candidates: { offset: number; cuts: number[] }[] = [];
   let mismatch = "The clips don't share footage.";
   for (const packet of olderVideo.packets) {
      if (packet.hash !== first.hash || packet.size !== first.size) continue;
      const offset = seconds(olderVideo, packet) - seconds(newerVideo, first);
      const cuts = align(older, newer, offset, "extends");
      if (typeof cuts === "string") mismatch = cuts;
      else candidates.push({ offset, cuts });
   }
   if (candidates.length > 1) return { kind: "refuse", reason: "The clips' shared footage is ambiguous." };
   if (!candidates.length) {
      const olderFirst = olderVideo.packets[0]!;
      const holders = newerVideo.packets.filter((packet) => packet.hash === olderFirst.hash && packet.size === olderFirst.size);
      const contained = holders.filter((packet) => {
         const offset = seconds(newerVideo, packet) - seconds(olderVideo, olderFirst);
         return typeof align(newer, older, offset, "inside") !== "string";
      });
      if (contained.length === 1) return { kind: "contained" };
      return { kind: "refuse", reason: contained.length > 1 ? "The clips' shared footage is ambiguous." : mismatch };
   }
   const { offset, cuts } = candidates[0]!;
   return joinAt(older, newer, offset, cuts);
}

/** Puts the newer clip right after the older one's last frame, for clips the encoder restarted between. */
export function planContinuation(older: PacketListing, newer: PacketListing): MergePlan {
   const refuse = (reason: string): MergePlan => ({ kind: "refuse", reason });
   const matching =
      older.streams.length === newer.streams.length &&
      older.streams.every((stream, index) => {
         const other = newer.streams[index]!;
         return stream.kind === other.kind && (stream.kind === "video" || stream.description === other.description);
      });
   if (!matching) return refuse("The clips were recorded with different settings.");
   if ([...older.streams, ...newer.streams].some((stream) => !stream.packets.length)) return refuse("A clip has an empty track.");
   const video = older.streams.findIndex((stream) => stream.kind === "video");
   if (video < 0) return refuse("The clips have no video track.");
   const end = (stream: ListedStream, packet: ListedPacket) => seconds(stream, packet) + packet.duration * stream.timeBase;
   const offset = end(older.streams[video]!, older.streams[video]!.packets.at(-1)!) - seconds(newer.streams[video]!, newer.streams[video]!.packets[0]!);
   const cuts = older.streams.map((stream, index) => {
      const next = seconds(newer.streams[index]!, newer.streams[index]!.packets[0]!) + offset;
      return stream.packets.filter((packet) => end(stream, packet) <= next + tolerance(stream)).length;
   });
   return joinAt(older, newer, offset, cuts, false);
}

function joinAt(older: PacketListing, newer: PacketListing, offset: number, cuts: number[], copied = true): MergePlan {
   const video = older.streams.findIndex((stream) => stream.kind === "video");
   const newerVideo = newer.streams[video]!;
   const expect = (stream: ListedStream, packet: ListedPacket, shift: number): ExpectedPacket => ({
      time: seconds(stream, packet) + shift,
      size: packet.size,
      ...(copied || stream.kind !== "video" ? { hash: packet.hash } : {}),
   });
   const expected = older.streams.map((stream, index) => [
      ...stream.packets.slice(0, cuts[index]).map((packet) => expect(stream, packet, 0)),
      ...newer.streams[index]!.packets.map((packet) => expect(newer.streams[index]!, packet, offset)),
   ]);
   const videoExpected = expected[video]!;
   const lastVideo = newerVideo.packets.at(-1)!;
   return {
      kind: "join",
      offset,
      cuts,
      olderCounts: older.streams.map((stream) => stream.packets.length),
      expected,
      duration: videoExpected.at(-1)!.time + lastVideo.duration * newerVideo.timeBase - videoExpected[0]!.time,
   };
}

export function verifyMerged(listing: PacketListing, plan: Extract<MergePlan, { kind: "join" }>): string | null {
   if (listing.streams.length !== plan.expected.length) return "The merged clip has a different number of tracks.";
   const video = listing.streams.findIndex((stream) => stream.kind === "video");
   if (video < 0) return "The merged clip has no video track.";
   const originActual = seconds(listing.streams[video]!, listing.streams[video]!.packets[0]!);
   const originExpected = plan.expected[video]![0]!.time;
   for (const [index, stream] of listing.streams.entries()) {
      const expected = plan.expected[index]!;
      if (stream.packets.length !== expected.length) return "The merged clip is missing footage.";
      const limit = tolerance(stream);
      for (const [position, packet] of stream.packets.entries()) {
         const want = expected[position]!;
         if (want.hash && (packet.hash !== want.hash || packet.size !== want.size)) return "The merged clip's footage differs from the originals.";
         const difference = seconds(stream, packet) - originActual - (want.time - originExpected);
         if (Math.abs(difference) > limit) return `The merged clip's tracks are out of sync: ${trackLabel(stream)} is ${milliseconds(difference)} off.`;
      }
   }
   return null;
}

/** Whether any packet changed or moved between two listings of the same tracks. */
export function packetsDiffer(before: PacketListing, after: PacketListing): boolean {
   const origin = ({ streams: [first] }: PacketListing) => (first?.packets[0] ? seconds(first, first.packets[0]) : 0);
   const shift = origin(after) - origin(before);
   return (
      before.streams.length !== after.streams.length ||
      before.streams.some((stream, index) => {
         const other = after.streams[index]!;
         const limit = Math.max(tolerance(stream), tolerance(other));
         return (
            stream.packets.length !== other.packets.length ||
            stream.packets.some((packet, position) => {
               const copy = other.packets[position]!;
               return packet.hash !== copy.hash || packet.size !== copy.size || Math.abs(seconds(other, copy) - seconds(stream, packet) - shift) > limit;
            })
         );
      })
   );
}

/** Lists every packet of a file, or only those of the given tracks. */
export async function listPackets(path: string, options: MediaOptions = {}, tracks?: readonly number[]): Promise<PacketListing> {
   const maps = (tracks?.map((track) => `0:${track}`) ?? ["0"]).flatMap((track) => ["-map", track]);
   const text = await runMedia("ffmpeg", [...ffmpegBase, "-copyts", "-i", path, ...maps, "-c", "copy", "-f", "framehash", "-hash", "md5", "-"], {
      belowNormal: true,
      maxOutput: 256 * 1024 * 1024,
      ...options,
   });
   return parsePacketListing(text);
}

async function formatStart(path: string, options: MediaOptions): Promise<number> {
   const text = await runMedia("ffprobe", ["-v", "error", "-show_entries", "format=start_time", "-of", "default=noprint_wrappers=1:nokey=1", path], options);
   const value = Number(text.trim());
   return Number.isFinite(value) ? value : 0;
}

async function trackNames(path: string, options: MediaOptions): Promise<Map<number, string>> {
   const text = await runMedia("ffprobe", ["-v", "error", "-show_entries", "stream=index:stream_tags=title,name", "-of", "json", path], options);
   const parsed = JSON.parse(text) as { streams?: { index?: number; tags?: { title?: string; name?: string } }[] };
   const names = new Map<number, string>();
   for (const stream of parsed.streams ?? []) {
      const name = stream.tags?.title?.trim() || stream.tags?.name?.trim();
      if (typeof stream.index === "number" && name) names.set(stream.index, name);
   }
   return names;
}

const concatPath = (path: string) => `'${path.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;

export interface MergeResult {
   kind: "merged" | "contained";
   duration: number;
   /** The older clip had another picture size, so it was encoded again to continue into the newer one. */
   resized?: boolean;
   info?: MediaInfo;
}

/** Fits the picture into another clip's size, with black bars when its shape differs. The sound is copied. */
async function resizeClip(source: string, output: string, target: string, { width, height }: MediaInfo, options: MediaOptions): Promise<void> {
   const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:-1:-1,setsar=1`;
   // Concat reads every file's timestamps in the first one's time base, so both need the same.
   const video = (await listPackets(target, options)).streams.find((stream) => stream.kind === "video");
   if (!video) throw new Error("The clips have no video track.");
   const container =
      extname(output).toLowerCase() === ".mkv"
         ? ["-f", "matroska"]
         : [...flags("-f mp4 -movflags +use_metadata_tags -movie_timescale 48000 -video_track_timescale"), String(Math.round(1 / video.timeBase))];
   await runMedia(
      "ffmpeg",
      [
         ...ffmpegBase,
         ...flags("-nostats -progress pipe:1 -y -i"),
         source,
         ...flags("-map 0 -c copy -vf"),
         fit,
         // Two threads leave a game and the recorder their CPU share. Without B-frames the last frame ends where the newer clip starts.
         // A keyframe distance and reference count like the recorder's matter: with less, GPU decoders skip frames when seeking near the join.
         ...flags("-c:v libx264 -preset veryfast -crf 16 -bf 0 -refs 4 -g 60 -threads 2 -pix_fmt yuv420p -fps_mode passthrough -enc_time_base 1:90000"),
         ...container,
         output,
      ],
      { ...options, belowNormal: true }
   );
}

/** Joins a clip with the one that extends it, or with the part of the same save from before the picture changed size. */
export async function mergeClips(older: string, newer: string, output: string, workFile: string, options: MediaOptions = {}): Promise<MergeResult> {
   const [olderInfo, newerInfo] = [await probe(older, options), await probe(newer, options)];
   if (olderInfo.width === newerInfo.width && olderInfo.height === newerInfo.height) return joinClips(older, newer, output, workFile, options, planMerge);
   const resized = `${workFile}${extname(output)}`;
   try {
      await resizeClip(older, resized, newer, newerInfo, options);
      const result = await joinClips(resized, newer, output, workFile, options, planContinuation);
      // The newer clip's only copy gets replaced, so every frame has to decode first.
      await runMedia("ffmpeg", [...ffmpegBase, ...flags("-nostats -progress pipe:1 -xerror -threads 2 -i"), output, ...flags("-map 0 -f null -")], {
         ...options,
         belowNormal: true,
      });
      return { ...result, resized: true };
   } catch (error) {
      await rm(output, { force: true });
      throw error;
   } finally {
      await rm(resized, { force: true });
   }
}

async function joinClips(
   older: string,
   newer: string,
   output: string,
   workFile: string,
   options: MediaOptions,
   planner: typeof planMerge
): Promise<MergeResult> {
   const [olderListing, newerListing] = [await listPackets(older, options), await listPackets(newer, options)];
   const plan = planner(olderListing, newerListing);
   if (plan.kind === "refuse") throw new Error(plan.reason);
   if (plan.kind === "contained") return { kind: "contained", duration: 0 };
   const [olderStart, newerStart] = [await formatStart(older, options), await formatStart(newer, options)];
   // Concat's H.264 auto-conversion adds parameter sets to keyframes. Clips from two encoder runs need those, and copies of one run must stay the same.
   const convert = planner === planContinuation ? "1" : "0";
   const duration = plan.offset - olderStart + newerStart;
   await writeFile(workFile, `ffconcat version 1.0\nfile ${concatPath(older)}\nduration ${duration.toFixed(6)}\nfile ${concatPath(newer)}\n`);
   try {
      const filters = plan.cuts.flatMap((cut, index) =>
         cut < plan.olderCounts[index]! ? [`-bsf:${index}`, `noise=drop=gte(n\\,${cut})*lt(n\\,${plan.olderCounts[index]})`] : []
      );
      // MP4 stores a track's name in user data that the concat demuxer drops.
      const names = [...(await trackNames(newer, options))].flatMap(([index, name]) => [`-metadata:s:${index}`, `title=${name}`]);
      // MP4 rounds each track's start to a movie tick, which at 1 ms moves tracks apart by more than the merge allows.
      // The index stays at the end: moving it to the front would write the whole file twice.
      const container =
         extname(output).toLowerCase() === ".mkv" ? ["-f", "matroska"] : ["-f", "mp4", "-movflags", "+use_metadata_tags", "-movie_timescale", "48000"];
      await runMedia(
         "ffmpeg",
         [
            ...ffmpegBase,
            ...flags("-nostats -progress pipe:1 -y -f concat -safe 0 -auto_convert"),
            convert,
            "-i",
            workFile,
            "-i",
            newer,
            ...flags("-map 0 -c copy"),
            ...filters,
            // Concat drops a file's own tags, like the one that names the game and when it was saved.
            "-map_metadata",
            "1",
            ...names,
            ...container,
            output,
         ],
         { belowNormal: true, ...options }
      );
      const problem = verifyMerged(await listPackets(output, options), plan);
      if (problem) throw new Error(problem);
      const [info, newerInfo] = [await probe(output), await probe(newer)];
      if (info.tracks.map((track) => track.title).join("\n") !== newerInfo.tracks.map((track) => track.title).join("\n"))
         throw new Error("The combined clip lost its audio track names.");
      return { kind: "merged", duration: plan.duration, info };
   } catch (error) {
      await rm(output, { force: true });
      throw error;
   } finally {
      await rm(workFile, { force: true });
   }
}
