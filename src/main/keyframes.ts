import { open } from "node:fs/promises";
import { boxes, payloadOf } from "./media-header-mp4";
import { Source, check } from "./media-header-shared";

type Table = "mdhd" | "hdlr" | "elst" | "stts" | "ctts" | "stss";
const parents = new Set(["edts", "mdia", "minf", "stbl"]);
const tables = new Set<string>(["mdhd", "hdlr", "elst", "stts", "ctts", "stss"] satisfies Table[]);

type Tables = Partial<Record<Table, Buffer>>;

async function readTables(source: Source, start: number, end: number, found: Tables = {}): Promise<Tables> {
   for await (const box of boxes(source, start, end)) {
      if (parents.has(box.type)) await readTables(source, box.payload, box.end, found);
      // The media's own handler comes before the one for its data.
      else if (tables.has(box.type)) found[box.type as Table] ??= await payloadOf(source, box);
   }
   return found;
}

/** The rows of a table, after its version, flags and count. */
function rows(data: Buffer, size: number, at = 4): Buffer[] {
   check(data.length >= at + 4);
   const count = data.readUInt32BE(at);
   check(count * size <= data.length - at - 4);
   return Array.from({ length: count }, (_, index) => data.subarray(at + 4 + index * size, at + 4 + (index + 1) * size));
}

/** Where the media starts on the track's own clock, in its timescale. */
function editStart(elst: Buffer | undefined): number {
   if (!elst) return 0;
   const wide = elst[0] === 1;
   const times = rows(elst, wide ? 20 : 12).map((row) => (wide ? Number(row.readBigInt64BE(8)) : row.readInt32BE(4)));
   return times.find((time) => time >= 0) ?? 0;
}

function lastKeyframe({ mdhd, elst, stts, ctts, stss }: Tables, seconds: number): number | null {
   check(!!mdhd && !!stts && mdhd.length >= 16);
   const timescale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12);
   check(timescale > 0);
   // Without this table every frame is a keyframe.
   if (!stss) return seconds;
   const keyframes = rows(stss, 4).map((row) => row.readUInt32BE(0));
   const offsets = ctts ? rows(ctts, 8).map((row) => ({ count: row.readUInt32BE(0), offset: row.readInt32BE(4) })) : [];
   const shift = editStart(elst);
   let best: number | null = null;
   let next = 0;
   let sample = 1;
   let time = 0;
   let run = 0;
   let runStart = 1;
   for (const row of rows(stts, 8)) {
      const [count, delta] = [row.readUInt32BE(0), row.readUInt32BE(4)];
      for (; next < keyframes.length && keyframes[next]! < sample + count; next++) {
         const keyframe = keyframes[next]!;
         while (offsets[run] && keyframe >= runStart + offsets[run]!.count) runStart += offsets[run++]!.count;
         const shown = (time + (keyframe - sample) * delta + (offsets[run]?.offset ?? 0) - shift) / timescale;
         if (shown > seconds) return best;
         best = Math.max(0, shown);
      }
      sample += count;
      time += count * delta;
   }
   return best;
}

/** The time of the last keyframe up to `seconds` in an MP4. Null when the file can't tell. */
export async function keyframeBefore(path: string, seconds: number): Promise<number | null> {
   const handle = await open(path, "r");
   try {
      const source = new Source(handle, (await handle.stat()).size);
      for await (const movie of boxes(source, 0, source.size)) {
         if (movie.type !== "moov") continue;
         for await (const track of boxes(source, movie.payload, movie.end)) {
            if (track.type !== "trak") continue;
            const found = await readTables(source, track.payload, track.end);
            if (found.hdlr?.toString("latin1", 8, 12) === "vide") return lastKeyframe(found, seconds);
         }
      }
      return null;
   } catch {
      return null;
   } finally {
      await handle.close().catch(() => undefined);
   }
}
