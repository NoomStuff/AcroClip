// Saves overlapping clips from one encoder session through the real OBS muxer, the way
// native/clip-writer.cpp does, and extends each pair with the app's merge. It checks the
// recorder's timing and the merge together without capturing anything.
//
//   bun scripts/simulate-extends.ts [--fps 60] [--pairs 40] [--format mp4|mkv]
//
// The muxer comes from resources/recorder (or ACROCLIP_MUX), FFmpeg from resources/media (or
// FFMPEG_PATH and FFPROBE_PATH). Exits 1 if any pair fails to merge.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { mergeClips } from "../src/main/clip-merge";
import { runMedia } from "../src/main/media";

const { values } = parseArgs({
   options: { fps: { type: "string", default: "60" }, pairs: { type: "string", default: "40" }, format: { type: "string", default: "mp4" } },
});
const fps = Number(values.fps);
const pairs = Number(values.pairs);
const format = values.format === "mkv" ? "mkv" : "mp4";
const mux = process.env["ACROCLIP_MUX"] ?? path.resolve("resources/recorder", process.platform === "win32" ? "obs-ffmpeg-mux.exe" : "obs-ffmpeg-mux");
if (!existsSync(mux)) throw new Error(`No OBS muxer at ${mux}. Fetch the recorder or set ACROCLIP_MUX.`);

// Mirrors clip-timing.hpp: a track's origin is the first frame's number in that track's ticks.
const clipOrigin = (frame: number, frameRate: number, trackRate: number) =>
   Math.floor(frame / frameRate) * trackRate + Math.floor(((frame % frameRate) * trackRate) / frameRate);
const audioTracks = 2;
const seconds = 40;

const folder = await mkdtemp(path.join(os.tmpdir(), "acroclip-extends-"));
try {
   // Keyframes land on frame numbers that drift against the frame rate, as hardware encoders' do.
   const video = path.join(folder, "session.h264");
   await runMedia("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=${fps}`, "-t", String(seconds)],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-g", String(fps * 2), "-sc_threshold", "0"],
      ...[
         "-force_key_frames",
         `expr:if(isnan(prev_forced_n),1,gte(n,prev_forced_n+${fps - 7}))`,
         "-x264-params",
         "aud=1:repeat-headers=1",
         "-f",
         "h264",
         video,
      ],
   ]);
   const audio = path.join(folder, "session.aac");
   await runMedia("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      String(seconds),
      "-ac",
      "2",
      "-c:a",
      "aac",
      "-f",
      "adts",
      audio,
   ]);

   const stream = await readFile(video);
   const frames = split(stream, (at) => stream[at + 3] === 1 && (stream[at + 4]! & 31) === 9);
   const keyframe = (frame: Buffer) => nalTypes(frame).includes(5);
   const header = Buffer.concat(nalUnits(frames[0]!).filter((unit) => [7, 8].includes(unit[unit[2] === 1 ? 3 : 4]! & 31)));
   const blocks = adts(await readFile(audio));
   const keyframes = frames.flatMap((frame, index) => (keyframe(frame) ? [index] : []));

   interface Packet {
      video: boolean;
      track: number;
      dts: number;
      rate: number;
      usec: number;
      keyframe: boolean;
      data: Buffer;
   }
   async function save(output: string, session: Packet[], from: number, to: number) {
      const first = session.indexOf(session.find((packet) => packet.video && packet.dts === from)!);
      const last = session.find((packet) => packet.video && packet.dts === to)!.usec;
      const packets = session.slice(first).filter((packet) => packet.usec <= last);
      const origin = packets[0]!;
      const args = [output, "1", String(audioTracks), "h264", "10000", "320", "180", "1", "1", "1", "1", "1", "0", String(fps), "1", "0", "aac"];
      for (let track = 0; track < audioTracks; track++) args.push(`Track ${track + 1}`, "160", "48000", "1024", "0", "2");
      args.push("", format === "mp4" ? "movie_timescale=48000" : "");
      const child = spawn(mux, args, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
      let errors = "";
      child.stderr.on("data", (data: Buffer) => (errors += data.toString()));
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      const write = (video: boolean, track: number, time: number, key: boolean, data: Buffer) => {
         const info = Buffer.alloc(32);
         info.writeBigInt64LE(BigInt(time), 0);
         info.writeBigInt64LE(BigInt(time), 8);
         info.writeUInt32LE(data.length, 16);
         info.writeUInt32LE(track, 20);
         info.writeInt32LE(video ? 0 : 1, 24);
         info.writeUInt8(key ? 1 : 0, 28);
         child.stdin.write(info);
         child.stdin.write(data);
      };
      write(true, 0, 0, false, header);
      for (let track = 0; track < audioTracks; track++) write(false, track, 0, false, Buffer.from([0x11, 0x90, 0x56, 0xe5, 0x00]));
      for (const packet of packets) write(packet.video, packet.track, packet.dts - clipOrigin(origin.dts, fps, packet.rate), packet.keyframe, packet.data);
      child.stdin.end();
      if ((await exited) !== 0) throw new Error(`The muxer failed: ${errors.trim()}`);
   }

   let seed = 1;
   const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >>> 8) % limit;
   };
   const results = new Map<string, number>();
   for (let pair = 0; pair < pairs; pair++) {
      // Each pair comes from a session that started at another moment, so every rounding case comes up.
      const videoStart = fps * 100 + random(fps * 50);
      const audioStart = Math.floor((videoStart * 48000) / fps) - 1024 - random(1024);
      const session: Packet[] = frames.map((data, index) => {
         const dts = videoStart + index;
         return { video: true, track: 0, dts, rate: fps, usec: Math.floor((dts * 1e6) / fps), keyframe: keyframe(data), data };
      });
      for (let track = 0; track < audioTracks; track++)
         blocks.forEach((data, index) => {
            const dts = audioStart + index * 1024;
            session.push({ video: false, track, dts, rate: 48000, usec: Math.floor((dts * 1e6) / 48000), keyframe: true, data });
         });
      session.sort((a, b) => a.usec - b.usec || Number(b.video) - Number(a.video) || a.track - b.track);
      const olderFrom = keyframes[1 + random(6)]!,
         newerFrom = keyframes[Math.floor(keyframes.length / 3) + random(6)]!;
      const [older, newer, merged] = ["older", "newer", "merged"].map((name) => path.join(folder, `${name}.${format}`)) as [string, string, string];
      await save(older, session, videoStart + olderFrom, videoStart + newerFrom + fps * 4);
      await save(newer, session, videoStart + newerFrom, videoStart + Math.min(newerFrom + fps * 12, frames.length - 1));
      const result = await mergeClips(older, newer, merged, path.join(folder, "merge.ffconcat")).then(
         (value) => value.kind,
         (error: unknown) => (error instanceof Error ? error.message : String(error))
      );
      results.set(result, (results.get(result) ?? 0) + 1);
      for (const file of [older, newer, merged]) await rm(file, { force: true });
   }
   for (const [result, count] of results) console.log(`${count} of ${pairs}: ${result}`);
   if (results.size !== 1 || !results.has("merged")) process.exitCode = 1;
} finally {
   await rm(folder, { recursive: true, force: true });
}

function split(data: Buffer, starts: (at: number) => boolean): Buffer[] {
   const at: number[] = [];
   for (let index = 0; index + 4 < data.length; index++)
      if (data[index] === 0 && data[index + 1] === 0 && data[index + 2] === 0 && starts(index)) at.push(index);
   return at.map((start, index) => data.subarray(start, at[index + 1] ?? data.length));
}
function nalUnits(frame: Buffer): Buffer[] {
   const at: number[] = [];
   for (let index = 0; index + 3 < frame.length; index++)
      if (frame[index] === 0 && frame[index + 1] === 0 && frame[index + 2] === 1) at.push(index > 0 && frame[index - 1] === 0 ? index - 1 : index);
   return at.map((start, index) => frame.subarray(start, at[index + 1] ?? frame.length));
}
function nalTypes(frame: Buffer): number[] {
   return nalUnits(frame).map((unit) => unit[unit[2] === 1 ? 3 : 4]! & 31);
}
function adts(data: Buffer): Buffer[] {
   const blocks: Buffer[] = [];
   for (let at = 0; at + 7 < data.length;) {
      const length = ((data[at + 3]! & 3) << 11) | (data[at + 4]! << 3) | (data[at + 5]! >> 5);
      blocks.push(data.subarray(at + 7, at + length));
      at += length;
   }
   return blocks;
}
