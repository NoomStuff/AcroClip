import { Metadata, check, checkAacConfig, cString, frameRate, reduceRational, rescale } from "./media-header-shared";
import type { ProbeResult, ProbeStream, Source } from "./media-header-shared";
import { codedSize } from "./media-header-video";

// ISO BMFF and QuickTime, following libavformat/mov.c.

export interface Box {
   type: string;
   start: number;
   payload: number;
   end: number;
}

export async function* boxes(source: Source, start: number, end: number): AsyncGenerator<Box> {
   let offset = start;
   while (end - offset >= 8) {
      const header = await source.bytes(offset, 8);
      const type = header.toString("latin1", 4, 8);
      let size = header.readUInt32BE(0),
         payload = offset + 8;
      if (size === 1) {
         check(end - offset >= 16);
         const large = (await source.bytes(offset + 8, 8)).readBigUInt64BE(0);
         check(large <= BigInt(Number.MAX_SAFE_INTEGER));
         size = Number(large);
         payload += 8;
      } else if (size === 0) size = end - offset;
      check(size >= payload - offset && offset + size <= end);
      yield { type, start: offset, payload, end: offset + size };
      offset += size;
   }
}

export const payloadOf = (source: Source, box: Box) => source.bytes(box.payload, box.end - box.payload);

const mp4Video: Record<string, { name: string; config: string }> = {
   avc1: { name: "h264", config: "avcC" },
   avc3: { name: "h264", config: "avcC" },
   hvc1: { name: "hevc", config: "hvcC" },
   hev1: { name: "hevc", config: "hvcC" },
   av01: { name: "av1", config: "av1C" },
};
const mp4Audio: Record<string, string> = { Opus: "opus", fLaC: "flac", "ac-3": "ac3", "ec-3": "eac3", alac: "alac" };
// Tracks that hold neither video nor audio, by handler and sample entry.
const mp4Other: Record<string, string> = { tmcd: "tmcd", meta: "mebx" };

interface Mp4Context {
   isom: boolean;
   qtCompatible: boolean;
   foundMdta: boolean;
   keys?: Array<string | undefined>;
   format: Metadata;
}

function descriptor(data: Buffer, offset: number): { tag: number; start: number; end: number } {
   const tag = data[offset];
   check(tag !== undefined);
   let length = 0,
      position = offset + 1;
   for (let count = 0; count < 4; count++) {
      const byte = data[position++];
      check(byte !== undefined);
      length = length * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) break;
   }
   check(position + length <= data.length);
   return { tag, start: position, end: position + length };
}

function esdsCodec(esds: Buffer): string {
   check(esds.length >= 4);
   let offset = 4;
   const es = descriptor(esds, offset);
   check(es.tag === 3);
   const flags = esds[es.start + 2];
   check(flags !== undefined);
   offset = es.start + 3;
   if (flags & 0x80) offset += 2;
   if (flags & 0x40) offset += 1 + (esds[offset] ?? 0);
   if (flags & 0x20) offset += 2;
   const config = descriptor(esds, offset);
   check(config.tag === 4 && config.end - config.start >= 13);
   check([0x40, 0x66, 0x67, 0x68].includes(esds[config.start] ?? 0));
   const specific = descriptor(esds, config.start + 13);
   check(specific.tag === 5 && specific.end > specific.start);
   checkAacConfig(esds.subarray(specific.start, specific.end));
   return "aac";
}

async function findEsds(source: Source, start: number, end: number, depth = 0): Promise<Buffer | undefined> {
   for await (const box of boxes(source, start, end)) {
      if (box.type === "esds") return payloadOf(source, box);
      if (box.type === "wave" && depth === 0) {
         const nested = await findEsds(source, box.payload, box.end, 1);
         if (nested) return nested;
      }
   }
   return undefined;
}

interface Mp4Track {
   handler?: string;
   timescale?: number;
   codecType?: "video" | "audio" | "data";
   codec?: string;
   width?: number;
   height?: number;
   frames?: bigint;
   sampleDuration?: bigint;
   mediaDuration?: bigint;
   edits?: Array<{ duration: bigint; time: bigint; rate: number }>;
   /** The first sample's composition offset. mov.c adds back its DTS shift, so the first PTS is this offset. */
   firstOffset?: bigint;
   sampleCount?: number;
   chunkCount?: number;
   chunkRuns?: Array<{ first: number; samples: number }>;
   tags: Metadata;
   seen: Set<string>;
}

function once(track: Mp4Track, type: string) {
   check(!track.seen.has(type));
   track.seen.add(type);
}

function readHandler(context: Mp4Context, track: Mp4Track, data: Buffer, isMediaHandler: boolean) {
   check(data.length >= 24);
   const subtype = data.toString("latin1", 8, 12);
   if (isMediaHandler) track.handler = subtype;
   else check(subtype !== "vide" && subtype !== "soun");
   const title = data.subarray(24);
   if (title.length && title[0]) {
      const pascal = !context.isom && title[0] === title.length - 1;
      track.tags.set("handler_name", cString(title.subarray(pascal ? 1 : 0)), true);
   }
}

async function readSampleEntry(context: Mp4Context, source: Source, track: Mp4Track, stsd: Box) {
   const header = await source.bytes(stsd.payload, Math.min(8, stsd.end - stsd.payload));
   check(header.length === 8 && header.readUInt32BE(4) === 1);
   const entries = boxes(source, stsd.payload + 8, stsd.end);
   const first = await entries.next();
   check(!first.done);
   const entry = first.value;
   const handler = track.handler;
   if (handler === "vide") {
      const codec = mp4Video[entry.type];
      check(codec !== undefined && entry.end - entry.start >= 86);
      const size = await source.bytes(entry.start + 32, 4);
      let config: Buffer | undefined;
      for await (const child of boxes(source, entry.start + 86, entry.end)) {
         if (child.type !== codec.config) continue;
         check(config === undefined);
         config = await payloadOf(source, child);
      }
      check(config !== undefined);
      track.codecType = "video";
      track.codec = codec.name;
      Object.assign(track, codedSize(codec.name, config, { width: size.readUInt16BE(0), height: size.readUInt16BE(2) }));
   } else if (handler === "soun") {
      check(entry.end - entry.start >= 36);
      const version = (await source.bytes(entry.start + 16, 2)).readUInt16BE(0);
      check(version <= 2);
      if (version > 0) check(!context.isom || context.qtCompatible);
      const children = entry.start + [36, 52, 72][version]!;
      check(children <= entry.end);
      let codec = mp4Audio[entry.type];
      if (entry.type === "mp4a") {
         const esds = await findEsds(source, children, entry.end);
         check(esds !== undefined);
         codec = esdsCodec(esds);
      }
      check(codec !== undefined);
      track.codecType = "audio";
      track.codec = codec;
   } else {
      check(handler !== undefined && mp4Other[handler] === entry.type);
      track.codecType = "data";
   }
}

function readStts(track: Mp4Track, data: Buffer) {
   check(data.length >= 8);
   const entries = data.readUInt32BE(4);
   check(entries <= (data.length - 8) / 8);
   let frames = 0,
      duration = 0;
   for (let index = 0; index < entries; index++) {
      const count = data.readUInt32BE(8 + index * 8),
         delta = data.readUInt32BE(12 + index * 8);
      check(delta < 0x80000000);
      frames += count;
      duration += count * delta;
   }
   check(Number.isSafeInteger(duration));
   track.frames = BigInt(frames);
   track.sampleDuration = BigInt(duration);
}

function firstCompositionOffset(data: Buffer): bigint {
   check(data.length >= 8);
   const entries = data.readUInt32BE(4);
   check(entries <= (data.length - 8) / 8);
   for (let index = 0; index < entries; index++) {
      const offset = data.readInt32BE(12 + index * 8);
      check(offset > -(1 << 28));
      if (data.readUInt32BE(8 + index * 8)) return BigInt(offset);
   }
   return 0n;
}

function readEdits(data: Buffer): Array<{ duration: bigint; time: bigint; rate: number }> {
   check(data.length >= 8);
   const version = data[0];
   check(version === 0 || version === 1);
   const count = data.readUInt32BE(4),
      size = version === 1 ? 20 : 12;
   check(count <= (data.length - 8) / size);
   return Array.from({ length: count }, (_, index) => {
      const at = 8 + index * size;
      return version === 1
         ? { duration: data.readBigUInt64BE(at), time: data.readBigInt64BE(at + 8), rate: data.readUInt32BE(at + 16) }
         : { duration: BigInt(data.readUInt32BE(at)), time: BigInt(data.readInt32BE(at + 4)), rate: data.readUInt32BE(at + 8) };
   });
}

/** The start and length libavformat gives a track, in its own timescale, after mov_fix_index applies the edit list. */
function trackTiming(track: Mp4Track, movieTimescale: bigint): { start?: bigint; length: bigint } {
   check(track.timescale !== undefined && track.timescale > 0 && track.mediaDuration !== undefined && track.frames !== undefined);
   const timescale = BigInt(track.timescale);
   check(track.sampleDuration !== undefined);
   let length = track.sampleDuration < track.mediaDuration ? track.sampleDuration : track.mediaDuration;
   if (!track.frames) return { length };
   if (!track.edits?.length) return { start: track.firstOffset ?? 0n, length };
   check(movieTimescale > 0n);
   let empty = 0n,
      total = 0n,
      used = 0;
   for (const edit of track.edits) {
      const duration = rescale(edit.duration, timescale, movieTimescale);
      check(duration < 1n << 62n && edit.time < 1n << 62n);
      total += duration;
      if (!used && edit.time === -1n) empty += duration;
      else {
         used++;
         check(edit.time >= 0n && edit.rate === 0x10000);
      }
   }
   check(used === 1);
   if (total < length) length = total;
   return { start: empty, length };
}

/** update_stream_timings in libavformat/demux.c, which sets the format duration of MP4 files. */
function formatDuration(streams: Array<{ timescale: bigint; start?: bigint; length: bigint; text: boolean }>): bigint {
   const microseconds = (value: bigint, timescale: bigint) => rescale(value, 1_000_000n, timescale);
   const min = (a: bigint | undefined, b: bigint) => (a === undefined || b < a ? b : a);
   const max = (a: bigint | undefined, b: bigint) => (a === undefined || b > a ? b : a);
   let start: bigint | undefined, startText: bigint | undefined, end: bigint | undefined, endText: bigint | undefined;
   let duration: bigint | undefined, durationText: bigint | undefined;
   for (const stream of streams) {
      if (stream.start !== undefined) {
         const first = microseconds(stream.start, stream.timescale);
         const last = first + microseconds(stream.length, stream.timescale);
         if (stream.text) {
            startText = min(startText, first);
            endText = max(endText, last);
         } else {
            start = min(start, first);
            end = max(end, last);
         }
      }
      const length = microseconds(stream.length, stream.timescale);
      if (stream.text) durationText = max(durationText, length);
      else duration = max(duration, length);
   }
   const second = 1_000_000n;
   if (startText !== undefined && (start === undefined || (start > startText && start - startText < second))) start = startText;
   if (endText !== undefined && (end === undefined || (end < endText && endText - end < second))) end = endText;
   if (durationText !== undefined && (duration === undefined || (duration < durationText && durationText - duration < second))) duration = durationText;
   if (start !== undefined && end !== undefined) duration = max(duration, end - start);
   check(duration !== undefined && duration > 0n);
   return duration;
}

async function readTrackUserData(source: Source, track: Mp4Track, udta: Box) {
   for await (const box of boxes(source, udta.payload, udta.end)) {
      check(box.type === "name");
      track.tags.set("name", cString(await payloadOf(source, box)));
   }
}

// Sizes and offsets past the end of the file are damage that ffmpeg indexes its own way, so only intact tables take the fast path.
async function readTable(source: Source, box: Box, entrySize: 0 | 4 | 8, countAt: number): Promise<number> {
   check(box.end - box.payload >= countAt + 4);
   const count = (await source.bytes(box.payload + countAt, 4)).readUInt32BE(0);
   if (!entrySize) return count;
   check(box.end - box.payload >= countAt + 4 + count * entrySize);
   const table = await source.bytes(box.payload + countAt + 4, count * entrySize);
   for (let index = 0; index < count; index++)
      check((entrySize === 8 ? Number(table.readBigUInt64BE(index * 8)) : table.readUInt32BE(index * 4)) < source.size);
   return count;
}

function readStsc(track: Mp4Track, data: Buffer) {
   check(data.length >= 8);
   const entries = data.readUInt32BE(4);
   check(entries <= (data.length - 8) / 12);
   // The sample description holds one entry, so every run has to use the first.
   for (let index = 0; index < entries; index++) check(data.readUInt32BE(16 + index * 12) === 1);
   track.chunkRuns = Array.from({ length: entries }, (_, index) => ({ first: data.readUInt32BE(8 + index * 12), samples: data.readUInt32BE(12 + index * 12) }));
}

function checkDataReferences(data: Buffer) {
   check(data.length >= 8);
   const entries = data.readUInt32BE(4);
   let offset = 8;
   check(entries > 0 && entries <= (data.length - offset) / 12);
   for (let index = 0; index < entries; index++) {
      check(offset + 12 <= data.length);
      const size = data.readUInt32BE(offset);
      check(size >= 12 && offset + size <= data.length);
      offset += size;
   }
}

// ffmpeg indexes samples through the chunk tables, so a damaged table changes what it reports even when the timing boxes are intact.
function checkSampleTables(track: Mp4Track) {
   const { sampleCount, chunkCount, chunkRuns } = track;
   check(sampleCount !== undefined && chunkCount !== undefined && chunkRuns !== undefined);
   check(track.frames === BigInt(sampleCount));
   let total = 0;
   for (const [index, run] of chunkRuns.entries()) {
      const end = chunkRuns[index + 1]?.first ?? chunkCount + 1;
      check(run.first >= 1 && run.samples > 0 && end > run.first && end <= chunkCount + 1 && (index > 0 || run.first === 1));
      total += (end - run.first) * run.samples;
   }
   check(total === sampleCount);
}

async function readTrack(context: Mp4Context, source: Source, trak: Box): Promise<Mp4Track> {
   const track: Mp4Track = { tags: new Metadata(), seen: new Set() };
   const walk = async (parent: Box, path: string): Promise<void> => {
      for await (const box of boxes(source, parent.payload, parent.end)) {
         const at = `${path}/${box.type}`;
         switch (at) {
            case "trak/edts":
            case "trak/mdia":
            case "trak/mdia/minf":
            case "trak/mdia/minf/dinf":
            case "trak/mdia/minf/stbl":
               once(track, at);
               await walk(box, at);
               break;
            case "trak/mdia/mdhd": {
               once(track, at);
               const data = await payloadOf(source, box);
               check(data.length >= 4);
               const version = data[0];
               check((version === 0 && data.length >= 16) || (version === 1 && data.length >= 24));
               track.timescale = data.readUInt32BE(version === 1 ? 20 : 12);
               track.mediaDuration = version === 1 ? data.readBigUInt64BE(24) : BigInt(data.readUInt32BE(16));
               check(track.mediaDuration < 1n << 62n && !(version === 0 && track.mediaDuration === 0xffffffffn));
               break;
            }
            case "trak/edts/elst":
               once(track, at);
               track.edits = readEdits(await payloadOf(source, box));
               break;
            case "trak/mdia/minf/dinf/dref":
               once(track, at);
               checkDataReferences(await payloadOf(source, box));
               break;
            case "trak/mdia/minf/stbl/stss":
               once(track, at);
               await readTable(source, box, 4, 4);
               break;
            case "trak/mdia/minf/stbl/ctts":
               once(track, at);
               track.firstOffset = firstCompositionOffset(await payloadOf(source, box));
               break;
            case "trak/mdia/hdlr":
               once(track, at);
               readHandler(context, track, await payloadOf(source, box), true);
               break;
            case "trak/mdia/minf/hdlr":
               once(track, at);
               readHandler(context, track, await payloadOf(source, box), false);
               break;
            case "trak/mdia/minf/stbl/stsd":
               once(track, at);
               check(track.seen.has("trak/mdia/hdlr"));
               await readSampleEntry(context, source, track, box);
               break;
            case "trak/mdia/minf/stbl/stts":
               once(track, at);
               readStts(track, await payloadOf(source, box));
               break;
            case "trak/mdia/minf/stbl/stsz":
            case "trak/mdia/minf/stbl/stz2": {
               once(track, "sample sizes");
               const uniform = box.type === "stsz" && box.end - box.payload >= 8 ? (await source.bytes(box.payload + 4, 4)).readUInt32BE(0) : 0;
               track.sampleCount = await readTable(source, box, uniform || box.type === "stz2" ? 0 : 4, 8);
               check(uniform * track.sampleCount < source.size);
               break;
            }
            case "trak/mdia/minf/stbl/stco":
            case "trak/mdia/minf/stbl/co64":
               once(track, "chunk offsets");
               track.chunkCount = await readTable(source, box, box.type === "co64" ? 8 : 4, 4);
               break;
            case "trak/mdia/minf/stbl/stsc":
               once(track, at);
               readStsc(track, await payloadOf(source, box));
               break;
            case "trak/udta":
               once(track, at);
               await readTrackUserData(source, track, box);
               break;
            default:
               check(
                  ![
                     "hdlr",
                     "meta",
                     "udta",
                     "mdhd",
                     "stsd",
                     "stts",
                     "ctts",
                     "stsz",
                     "stz2",
                     "stco",
                     "co64",
                     "stsc",
                     "elst",
                     "edts",
                     "mvex",
                     "moof",
                     "trak",
                     "ilst",
                     "keys",
                  ].includes(box.type)
               );
         }
      }
   };
   await walk(trak, "trak");
   check(track.codecType !== undefined);
   checkSampleTables(track);
   return track;
}

async function readMovieMeta(context: Mp4Context, source: Source, meta: Box) {
   // mov_read_meta scans four bytes at a time for the handler, so both the ISO and QuickTime layouts work.
   let position = meta.payload,
      remaining = meta.end - meta.payload,
      start: number | undefined;
   while (remaining > 8) {
      const tag = (await source.bytes(position, 4)).toString("latin1");
      position += 4;
      remaining -= 4;
      if (tag === "hdlr") {
         start = position - 8;
         break;
      }
   }
   if (start === undefined) return;
   for await (const box of boxes(source, start, meta.end)) {
      if (box.type === "hdlr") {
         const data = await payloadOf(source, box);
         check(data.length >= 12);
         if (data.toString("latin1", 8, 12) === "mdta") context.foundMdta = true;
      } else if (box.type === "keys") {
         if (!context.foundMdta || context.keys) continue;
         const data = await payloadOf(source, box);
         check(data.length >= 8);
         const count = data.readUInt32BE(4);
         check(count < 65536);
         const keys: Array<string | undefined> = [undefined];
         let offset = 8;
         for (let index = 1; index <= count; index++) {
            check(offset + 8 <= data.length);
            const size = data.readUInt32BE(offset);
            check(size >= 8 && offset + size <= data.length);
            keys.push(data.toString("latin1", offset + 4, offset + 8) === "mdta" ? cString(data.subarray(offset + 8, offset + size)) : undefined);
            offset += size;
         }
         context.keys = keys;
      } else if (box.type === "ilst") {
         for await (const item of boxes(source, box.payload, box.end)) {
            check(item.type !== "covr" && item.type !== "----");
            if (!context.foundMdta || !context.keys) continue;
            const index = (await source.bytes(item.start + 4, 4)).readUInt32BE(0);
            const key = index > 0 && index < context.keys.length ? context.keys[index] : undefined;
            if (key === undefined || item.end - item.payload <= 8) continue;
            const data = await payloadOf(source, item);
            const size = data.readUInt32BE(0);
            if (data.toString("latin1", 4, 8) !== "data" || size > data.length || size < 16) continue;
            check(data.readUInt32BE(8) === 1);
            context.format.set(key, cString(data.subarray(16, size)));
         }
      } else check(box.type !== "meta" && box.type !== "udta");
   }
}

export async function readMp4(source: Source): Promise<ProbeResult> {
   const context: Mp4Context = { isom: false, qtCompatible: false, foundMdta: false, format: new Metadata() };
   let moov: Box | undefined;
   let offset = 0;
   while (source.size - offset >= 8) {
      const header = await source.bytes(offset, Math.min(16, source.size - offset));
      const type = header.toString("latin1", 4, 8);
      let size = header.readUInt32BE(0),
         payload = offset + 8;
      if (size === 1) {
         check(header.length === 16);
         const large = header.readBigUInt64BE(8);
         check(large <= BigInt(Number.MAX_SAFE_INTEGER));
         size = Number(large);
         payload += 8;
      } else if (size === 0) size = source.size - offset;
      if (size < payload - offset) break;
      check(!["moof", "mfra", "sidx", "styp", "meta"].includes(type));
      if (offset + size > source.size) {
         // Interrupted recordings leave a truncated last box, which ffmpeg reads up to the end.
         check(type !== "moov");
         break;
      }
      if (type === "ftyp" && !moov) {
         const data = await source.bytes(payload, size - (payload - offset));
         check(data.length >= 8);
         context.isom = data.toString("latin1", 0, 4) !== "qt  ";
         for (let brand = 8; brand + 4 <= data.length; brand += 4) if (data.toString("latin1", brand, brand + 4) === "qt  ") context.qtCompatible = true;
      } else if (type === "moov") {
         check(!moov);
         moov = { type, start: offset, payload, end: offset + size };
      }
      offset += size;
   }
   check(moov !== undefined);
   let movieTimescale: bigint | undefined;
   const tracks: Mp4Track[] = [];
   for await (const box of boxes(source, moov.payload, moov.end)) {
      if (box.type === "mvhd") {
         check(movieTimescale === undefined && !tracks.length);
         const data = await payloadOf(source, box);
         check(data.length >= 4);
         const version = data[0];
         check((version === 0 && data.length >= 16) || (version === 1 && data.length >= 24));
         movieTimescale = BigInt(data.readUInt32BE(version === 1 ? 20 : 12));
      } else if (box.type === "trak") tracks.push(await readTrack(context, source, box));
      else if (box.type === "meta") await readMovieMeta(context, source, box);
      else if (box.type === "udta") {
         for await (const child of boxes(source, box.payload, box.end)) {
            if (child.type === "meta") await readMovieMeta(context, source, child);
            else check(!["hdlr", "keys", "ilst", "udta"].includes(child.type));
         }
      } else check(!["mvex", "trak", "hdlr", "keys", "ilst", "cmov"].includes(box.type));
   }
   check(movieTimescale !== undefined);
   const timings = tracks.map((track) => ({
      ...trackTiming(track, movieTimescale),
      timescale: BigInt(track.timescale ?? 0),
      text: track.codecType === "data",
   }));
   const duration = Number(formatDuration(timings)) / 1e6;
   const streams = tracks.map((track, index): ProbeStream => {
      const tags = track.tags.streamTags();
      check(track.codecType !== undefined);
      const timing = timings[index]!;
      const stream: ProbeStream = {
         index,
         codec_type: track.codecType,
         ...(track.codec ? { codec_name: track.codec } : {}),
         ...(timing.start === undefined ? {} : { start_pts: Number(timing.start) }),
         duration_ts: Number(timing.length),
      };
      if (track.codecType === "video") {
         check(track.timescale !== undefined && track.timescale > 0);
         const fps =
            track.frames && track.sampleDuration && track.frames < 0x7fffffffn
               ? reduceRational(BigInt(track.timescale) * track.frames, track.sampleDuration, 0x7fffffffn)
               : undefined;
         Object.assign(stream, { width: track.width, height: track.height, avg_frame_rate: fps ? frameRate(fps) : "0/0" });
      }
      return tags ? { ...stream, tags } : stream;
   });
   const tag = context.format.get("acroclip");
   return { format: { duration, ...(tag === undefined ? {} : { tags: { acroclip: tag } }) }, streams };
}
