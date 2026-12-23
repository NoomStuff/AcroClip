import { Metadata, check, checkAacConfig, cString, frameRate, reduceRational } from "./media-header-shared";
import type { ProbeResult, ProbeStream, Source } from "./media-header-shared";
import { codedSize } from "./media-header-video";

// Matroska and WebM, following libavformat/matroskadec.c.

export const ebml = {
   header: 0x1a45dfa3,
   docType: 0x4282,
   readVersion: 0x42f7,
   maxIdLength: 0x42f2,
   maxSizeLength: 0x42f3,
   segment: 0x18538067,
   seekHead: 0x114d9b74,
   seek: 0x4dbb,
   seekId: 0x53ab,
   seekPosition: 0x53ac,
   info: 0x1549a966,
   timestampScale: 0x2ad7b1,
   duration: 0x4489,
   tracks: 0x1654ae6b,
   trackEntry: 0xae,
   trackUid: 0x73c5,
   trackType: 0x83,
   codecId: 0x86,
   codecPrivate: 0x63a2,
   name: 0x536e,
   defaultDuration: 0x23e383,
   video: 0xe0,
   pixelWidth: 0xb0,
   pixelHeight: 0xba,
   color: 0x55b0,
   projection: 0x7670,
   audio: 0xe1,
   videoFrameRate: 0x2383e3,
   contentEncodings: 0x6d80,
   trackOperation: 0xe2,
   tags: 0x1254c367,
   tag: 0x7373,
   targets: 0x63c0,
   targetType: 0x63ca,
   tagTrackUid: 0x63c5,
   tagChapterUid: 0x63c4,
   tagAttachmentUid: 0x63c6,
   simpleTag: 0x67c8,
   tagName: 0x45a3,
   tagLanguage: 0x447a,
   tagLanguageBcp47: 0x447b,
   tagDefault: 0x4484,
   tagDefaultBug: 0x44b4,
   tagString: 0x4487,
   cluster: 0x1f43b675,
} as const;

const matroskaCodecs: Record<string, { type: 1 | 2; name: string }> = {
   "V_MPEG4/ISO/AVC": { type: 1, name: "h264" },
   "V_MPEGH/ISO/HEVC": { type: 1, name: "hevc" },
   V_AV1: { type: 1, name: "av1" },
   A_OPUS: { type: 2, name: "opus" },
   A_VORBIS: { type: 2, name: "vorbis" },
   A_FLAC: { type: 2, name: "flac" },
   A_AC3: { type: 2, name: "ac3" },
   A_EAC3: { type: 2, name: "eac3" },
   "A_MPEG/L3": { type: 2, name: "mp3" },
};
const matroskaCodec = (id: string) => matroskaCodecs[id] ?? (id === "A_AAC" || id.startsWith("A_AAC/") ? { type: 2 as const, name: "aac" } : undefined);

interface Element {
   id: number;
   data: number;
   end: number | undefined;
}

function vint(bytes: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } {
   const first = bytes[offset];
   check(first !== undefined && first !== 0);
   const length = Math.clz32(first) - 23;
   check(offset + length <= bytes.length);
   let value = keepMarker ? first : first & (0xff >> length);
   let unknown = value === 0xff >> length;
   for (let index = 1; index < length; index++) {
      const byte = bytes[offset + index]!;
      value = value * 256 + byte;
      unknown &&= byte === 0xff;
   }
   check(Number.isSafeInteger(value));
   return { value, length, unknown: !keepMarker && unknown };
}

async function element(source: Source, offset: number): Promise<Element> {
   const bytes = await source.bytes(offset, Math.min(12, source.size - offset));
   const id = vint(bytes, 0, true);
   check(id.length <= 4);
   const size = vint(bytes, id.length, false);
   const data = offset + id.length + size.length;
   return { id: id.value, data, end: size.unknown ? undefined : data + size.value };
}

/** Parses a buffered master element's children. */
function* children(data: Buffer): Generator<{ id: number; body: Buffer }> {
   let offset = 0;
   while (offset < data.length) {
      const id = vint(data, offset, true);
      check(id.length <= 4);
      const size = vint(data, offset + id.length, false);
      check(!size.unknown);
      const body = offset + id.length + size.length;
      check(body + size.value <= data.length);
      yield { id: id.value, body: data.subarray(body, body + size.value) };
      offset = body + size.value;
   }
}

/** Fails on a child that runs past its parent, which ffprobe rejects even where its value isn't used. */
function checkChildren(data: Buffer) {
   Array.from(children(data));
}

function uint(body: Buffer): bigint {
   check(body.length <= 8);
   let value = 0n;
   for (const byte of body) value = (value << 8n) | BigInt(byte);
   return value;
}
function float(body: Buffer): number {
   if (body.length === 0) return 0;
   if (body.length === 4) return body.readFloatBE(0);
   check(body.length === 8);
   return body.readDoubleBE(0);
}

interface MatroskaTrack {
   uid: bigint;
   type: bigint;
   codec?: string;
   codecPrivate?: Buffer;
   name?: string;
   defaultDuration: bigint;
   width: bigint;
   height: bigint;
   tags: Metadata;
}
interface SimpleTag {
   name?: string;
   value?: string;
   language: string;
   isDefault: bigint;
   nested: SimpleTag[];
}
interface MatroskaTag {
   trackUid: bigint;
   otherTarget: boolean;
   targetType?: string;
   simple: SimpleTag[];
}

function parseSimpleTag(data: Buffer): SimpleTag {
   const tag: SimpleTag = { language: "und", isDefault: 0n, nested: [] };
   for (const child of children(data)) {
      if (child.id === ebml.tagName) tag.name = cString(child.body);
      else if (child.id === ebml.tagString) tag.value = cString(child.body);
      else if (child.id === ebml.tagLanguage) tag.language = cString(child.body);
      else if (child.id === ebml.tagDefault || child.id === ebml.tagDefaultBug) tag.isDefault = uint(child.body);
      else if (child.id === ebml.simpleTag) tag.nested.push(parseSimpleTag(child.body));
      else check(child.id !== ebml.tagLanguageBcp47);
   }
   return tag;
}

function parseTags(data: Buffer, into: MatroskaTag[]) {
   for (const child of children(data)) {
      if (child.id !== ebml.tag) continue;
      const tag: MatroskaTag = { trackUid: 0n, otherTarget: false, simple: [] };
      for (const part of children(child.body)) {
         if (part.id === ebml.targets) {
            for (const target of children(part.body)) {
               if (target.id === ebml.tagTrackUid) tag.trackUid = uint(target.body);
               else if (target.id === ebml.tagChapterUid || target.id === ebml.tagAttachmentUid) tag.otherTarget ||= uint(target.body) !== 0n;
               else if (target.id === ebml.targetType) tag.targetType = cString(target.body);
            }
         } else if (part.id === ebml.simpleTag) tag.simple.push(parseSimpleTag(part.body));
      }
      into.push(tag);
   }
}

function applyTags(tags: SimpleTag[], metadata: Metadata, prefix: string | undefined) {
   for (const tag of tags) {
      if (tag.name === undefined) continue;
      const language = tag.language && tag.language !== "und" ? tag.language : undefined;
      const key = prefix === undefined ? tag.name : `${prefix}/${tag.name}`;
      if (tag.isDefault || !language) {
         metadata.set(key, tag.value);
         applyTags(tag.nested, metadata, key);
      }
      if (language) {
         metadata.set(`${key}-${language}`, tag.value);
         applyTags(tag.nested, metadata, `${key}-${language}`);
      }
   }
}

function parseTracks(data: Buffer): MatroskaTrack[] {
   const tracks: MatroskaTrack[] = [];
   for (const child of children(data)) {
      if (child.id !== ebml.trackEntry) continue;
      const track: MatroskaTrack = { uid: 0n, type: 0n, defaultDuration: 0n, width: 0n, height: 0n, tags: new Metadata() };
      for (const part of children(child.body)) {
         if (part.id === ebml.trackUid) track.uid = uint(part.body);
         else if (part.id === ebml.trackType) track.type = uint(part.body);
         else if (part.id === ebml.codecId) track.codec = cString(part.body);
         else if (part.id === ebml.codecPrivate) track.codecPrivate = part.body;
         else if (part.id === ebml.name) track.name = cString(part.body);
         else if (part.id === ebml.defaultDuration) track.defaultDuration = uint(part.body);
         else if (part.id === ebml.video) {
            for (const video of children(part.body)) {
               if (video.id === ebml.pixelWidth) track.width = uint(video.body);
               else if (video.id === ebml.pixelHeight) track.height = uint(video.body);
               else if (video.id === ebml.color || video.id === ebml.projection) checkChildren(video.body);
               else check(video.id !== ebml.videoFrameRate);
            }
         } else if (part.id === ebml.audio) checkChildren(part.body);
         else check(part.id !== ebml.contentEncodings && part.id !== ebml.trackOperation);
      }
      tracks.push(track);
   }
   return tracks;
}

export async function readMatroska(source: Source): Promise<ProbeResult> {
   const header = await element(source, 0);
   check(header.id === ebml.header && header.end !== undefined && header.end - header.data < 4096);
   let docType = "matroska";
   for (const child of children(await source.bytes(header.data, header.end - header.data))) {
      if (child.id === ebml.docType) docType = cString(child.body);
      else if (child.id === ebml.readVersion) check(uint(child.body) <= 1n);
      else if (child.id === ebml.maxIdLength) check(uint(child.body) <= 4n);
      else if (child.id === ebml.maxSizeLength) check(uint(child.body) <= 8n);
   }
   check(docType === "matroska" || docType === "webm");
   const segment = await element(source, header.end);
   check(segment.id === ebml.segment);
   const segmentStart = segment.data;
   const segmentEnd = Math.min(segment.end ?? source.size, source.size);
   let info: Buffer | undefined, tracksData: Buffer | undefined;
   const tags: MatroskaTag[] = [];
   const seeks: Array<{ id: number; position: number }> = [];
   const parsed = new Set<string>();
   const load = async (id: number, at: number) => {
      const item = await element(source, at);
      check(item.id === id && item.end !== undefined && item.end <= source.size);
      const data = await source.bytes(item.data, item.end - item.data);
      if (id === ebml.info) info = data;
      else if (id === ebml.tracks) tracksData = data;
      else if (id === ebml.tags) parseTags(data, tags);
      else if (id === ebml.seekHead) {
         for (const seek of children(data)) {
            if (seek.id !== ebml.seek) continue;
            let seekId: number | undefined, position: bigint | undefined;
            for (const part of children(seek.body)) {
               if (part.id === ebml.seekId) seekId = Number(uint(part.body));
               else if (part.id === ebml.seekPosition) position = uint(part.body);
            }
            if (seekId !== undefined && position !== undefined && position <= BigInt(Number.MAX_SAFE_INTEGER))
               seeks.push({ id: seekId, position: Number(position) });
         }
      }
      return item.end;
   };
   const single = new Set<number>([ebml.info, ebml.tracks]);
   const mark = (id: number, at: number) => {
      const key = single.has(id) ? String(id) : `${id}@${at}`;
      if (parsed.has(key)) return false;
      parsed.add(key);
      return true;
   };
   let offset = segmentStart,
      foundCluster = false;
   while (offset < segmentEnd) {
      const item = await element(source, offset);
      if (item.id === ebml.cluster) {
         foundCluster = true;
         break;
      }
      check(item.end !== undefined && item.end <= segmentEnd);
      if (item.id === ebml.info || item.id === ebml.tracks || item.id === ebml.tags || item.id === ebml.seekHead) {
         check(mark(item.id, offset));
         await load(item.id, offset);
      }
      offset = item.end;
   }
   check(foundCluster);
   for (let index = 0; index < seeks.length && index < 64; index++) {
      const { id, position } = seeks[index]!;
      const at = segmentStart + position;
      if (id !== ebml.info && id !== ebml.tracks && id !== ebml.tags && id !== ebml.seekHead) {
         // libavformat parses whatever level-1 element sits at a seek target, so a damaged SeekID can make it read Tracks twice.
         if (at < source.size) {
            const found = await element(source, at).catch(() => undefined);
            check(found === undefined || (found.id !== ebml.info && found.id !== ebml.tracks && found.id !== ebml.tags && found.id !== ebml.seekHead));
         }
         continue;
      }
      if (!mark(id, at)) continue;
      await load(id, at);
   }
   check(info !== undefined && tracksData !== undefined);
   let scale = 1000000n,
      length = 0;
   for (const child of children(info)) {
      if (child.id === ebml.timestampScale) scale = uint(child.body) || 1000000n;
      else if (child.id === ebml.duration) length = float(child.body);
   }
   check(Number.isFinite(length) && length > 0);
   const duration = Math.trunc((length * Number(scale) * 1000) / 1000000);
   check(duration > 0);
   const tracks = parseTracks(tracksData);
   for (const track of tracks) {
      check(track.codec !== undefined && matroskaCodec(track.codec)?.type === Number(track.type));
      if (track.codecPrivate?.length && matroskaCodec(track.codec)?.name === "aac") checkAacConfig(track.codecPrivate);
      if (track.name !== undefined) track.tags.set("title", track.name);
   }
   const format = new Metadata();
   for (const tag of tags) {
      if (tag.otherTarget) continue;
      if (tag.trackUid) {
         for (const track of tracks) if (track.uid === tag.trackUid) applyTags(tag.simple, track.tags, undefined);
      } else applyTags(tag.simple, format, tag.targetType);
   }
   const streams = tracks.map((track, index): ProbeStream => {
      const codec = matroskaCodec(track.codec ?? "");
      check(codec !== undefined);
      const tags = track.tags.streamTags();
      const stream: ProbeStream = { index, codec_type: codec.type === 1 ? "video" : "audio", codec_name: codec.name };
      if (codec.type === 1) {
         check(track.width <= 0xffffn && track.height <= 0xffffn);
         const fps = track.defaultDuration ? reduceRational(1000000000n, track.defaultDuration, 30000n) : undefined;
         check(fps !== undefined);
         check(track.codecPrivate !== undefined);
         const size = codedSize(codec.name, track.codecPrivate, { width: Number(track.width), height: Number(track.height) });
         Object.assign(stream, { ...size, avg_frame_rate: frameRate(fps) });
      }
      return tags ? { ...stream, tags } : stream;
   });
   const tag = format.get("acroclip");
   return { format: { duration: duration / 1e6, ...(tag === undefined ? {} : { tags: { acroclip: tag } }) }, streams };
}
