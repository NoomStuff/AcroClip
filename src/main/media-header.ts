import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { readMatroska, ebml } from "./media-header-matroska";
import { readMp4 } from "./media-header-mp4";
import { Source, check } from "./media-header-shared";
import type { ProbeResult } from "./media-header-shared";

export type { ProbeResult, ProbeStream, ProbeTags } from "./media-header-shared";

/** Like readMediaHeader, but says why a file needs ffprobe. */
export async function inspectMediaHeader(path: string): Promise<ProbeResult | Error> {
   let handle: FileHandle | undefined;
   try {
      handle = await open(path, "r");
      const { size } = await handle.stat();
      const source = new Source(handle, size);
      const start = await source.bytes(0, Math.min(size, 12));
      check(start.length >= 8);
      let result: ProbeResult;
      if (start.readUInt32BE(0) === ebml.header) result = await readMatroska(source);
      else if (["ftyp", "moov", "mdat", "free", "skip", "wide"].includes(start.toString("latin1", 4, 8))) result = await readMp4(source);
      else return new Error("Not an MP4 or Matroska file.");
      const video = result.streams?.find((stream) => stream.codec_type === "video");
      check(video !== undefined && !!video.width && !!video.height);
      return result;
   } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
   } finally {
      await handle?.close().catch(() => undefined);
   }
}

/**
 * Reads container metadata without starting ffprobe. Returns undefined for anything outside the
 * layouts it reproduces exactly, including damaged and fragmented files.
 */
export async function readMediaHeader(path: string): Promise<ProbeResult | undefined> {
   const result = await inspectMediaHeader(path);
   return result instanceof Error ? undefined : result;
}
