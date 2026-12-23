import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { readMediaHeader } from "../src/main/media-header";
import { ffmpegBase, probe, probeWithFfprobe, runMedia } from "../src/main/media";

type Outcome = { info: Awaited<ReturnType<typeof probe>> } | { error: string };

async function outcome(read: Promise<Awaited<ReturnType<typeof probe>>>): Promise<Outcome> {
   try {
      return { info: await read };
   } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
   }
}

/** Holds the in-process reader to exactly what ffprobe reports, and says whether it skipped ffprobe. */
export async function assertSameAsFfprobe(file: string, label = file): Promise<boolean> {
   const fast = (await readMediaHeader(file)) !== undefined;
   const [actual, expected] = [await outcome(probe(file)), await outcome(probeWithFfprobe(file))];
   assert.deepStrictEqual(actual, expected, `${label} reads the same in process as through ffprobe`);
   return fast;
}

/** The recorder's appendMp4Tag from native/clip-tags.hpp. */
async function appendMp4Tag(path: string, key: string, value: string) {
   const file = await readFile(path);
   let offset = 0,
      last = 0;
   while (offset + 8 <= file.length) {
      last = offset;
      offset += file.readUInt32BE(offset);
   }
   assert.equal(file.toString("latin1", last + 4, last + 8), "moov");
   const u32 = (value: number) => {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32BE(value);
      return bytes;
   };
   const box = (type: string, payload: Buffer) => Buffer.concat([u32(8 + payload.length), Buffer.from(type, "latin1"), payload]);
   const keys = Buffer.concat([u32(0), u32(1), u32(8 + key.length), Buffer.from(`mdta${key}`)]);
   const item = box("data", Buffer.concat([u32(1), u32(0), Buffer.from(value)]));
   const ilst = Buffer.concat([u32(8 + item.length), u32(1), item]);
   const handler = Buffer.concat([Buffer.alloc(8), Buffer.from("mdta"), Buffer.alloc(13)]);
   const meta = box("meta", Buffer.concat([Buffer.alloc(4), box("hdlr", handler), box("keys", keys), box("ilst", ilst)]));
   const size = file.readUInt32BE(last);
   await writeFile(path, Buffer.concat([file, meta]));
   const handle = await open(path, "r+");
   try {
      await handle.write(u32(size + meta.length), 0, 4, last);
   } finally {
      await handle.close();
   }
}

/** Rewrites the width and height an MP4 sample entry declares, which can disagree with the codec configuration. */
async function setSampleEntrySize(path: string, types: readonly string[], width: number, height: number) {
   const file = await readFile(path);
   const entry = Math.max(...types.map((type) => file.indexOf(type, file.indexOf("stsd"), "latin1"))) - 4;
   assert.ok(entry > 0);
   file.writeUInt16BE(width, entry + 32);
   file.writeUInt16BE(height, entry + 34);
   await writeFile(path, file);
}

const allVideos = [
   { name: "h264", size: "322x182", rate: "30000/1001", encode: ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2"] },
   { name: "h264-high", size: "640x360", rate: "60", encode: ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv444p"] },
   { name: "hevc", size: "322x182", rate: "30", encode: ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=none"] },
   { name: "av1", size: "320x180", rate: "60", encode: ["-c:v", "libsvtav1", "-preset", "12", "-svtav1-params", "log-level=0"] },
] as const;
const allAudios = [
   { name: "silent", codec: "", titles: [] },
   { name: "aac", codec: "aac", titles: ["Master"] },
   { name: "aac3", codec: "aac", titles: ["Master", "", "Microphone"] },
   { name: "opus", codec: "libopus", titles: [""] },
   { name: "opus3", codec: "libopus", titles: ["Game", "Voice chat", ""] },
] as const;
const containers = [
   { name: "mp4", extension: "mp4", flags: [] },
   { name: "faststart", extension: "mp4", flags: ["-movflags", "+faststart"] },
   { name: "keys", extension: "mp4", flags: ["-movflags", "+use_metadata_tags", "-metadata", 'acroclip={"version":1,"source":"Keys"}'] },
   { name: "mov", extension: "mov", flags: [] },
   { name: "mkv", extension: "mkv", flags: ["-metadata", 'acroclip={"version":1,"source":"Matroska"}'] },
   { name: "webm", extension: "webm", flags: [] },
] as const;

export async function checkMediaHeaders(workspace: string): Promise<void> {
   // Controlled ffmpeg builds differ per platform, so each codec is covered wherever its encoder exists.
   const listed = await runMedia("ffmpeg", [...ffmpegBase, "-encoders"]);
   const encodes = (encoder: string) => new RegExp(`^\\s*\\S+\\s+${encoder}\\s`, "m").test(listed);
   const videos = allVideos.filter((video) => encodes(video.encode[1]));
   const audios = allAudios.filter((audio) => !audio.codec || encodes(audio.codec));
   assert.ok(videos.some((video) => video.name === "h264") && audios.some((audio) => audio.codec === "aac"), "ffmpeg must encode H.264 and AAC");
   const covered = new Set<string>(videos.map((video) => video.name));
   const root = join(workspace, "media-headers");
   await mkdir(root, { recursive: true });
   const sources = join(root, "sources");
   await mkdir(sources);
   const tones = [220, 440, 660];
   for (const video of videos)
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         "-y",
         "-f",
         "lavfi",
         "-i",
         `testsrc2=s=${video.size}:r=${video.rate}`,
         "-t",
         "1.2",
         ...video.encode,
         join(sources, `${video.name}.mkv`),
      ]);
   for (const codec of [...new Set(audios.flatMap((audio) => (audio.codec ? [audio.codec] : [])))])
      for (const [index, tone] of tones.entries())
         await runMedia("ffmpeg", [
            ...ffmpegBase,
            "-y",
            "-f",
            "lavfi",
            "-i",
            `sine=f=${tone}:r=48000`,
            "-t",
            "1.25",
            "-c:a",
            codec,
            join(sources, `${codec}-${index}.mka`),
         ]);
   let fast = 0,
      total = 0;
   const expectFast = async (file: string, label: string) => {
      total++;
      if (await assertSameAsFfprobe(file, label)) fast++;
      else assert.fail(`${label} should not need ffprobe`);
   };
   for (const video of videos)
      for (const audio of audios)
         for (const container of containers) {
            if (container.name === "webm" && (video.name !== "av1" || audio.codec === "aac")) continue;
            if (container.name === "mov" && (audio.codec === "libopus" || video.name === "av1")) continue;
            const output = join(root, `${video.name}-${audio.name}-${container.name}.${container.extension}`);
            const inputs = audio.titles.flatMap((_, index) => ["-i", join(sources, `${audio.codec}-${index}.mka`)]);
            const maps = audio.titles.flatMap((title, index) => ["-map", `${index + 1}:a`, ...(title ? [`-metadata:s:a:${index}`, `title=${title}`] : [])]);
            await runMedia("ffmpeg", [
               ...ffmpegBase,
               "-y",
               "-i",
               join(sources, `${video.name}.mkv`),
               ...inputs,
               "-map",
               "0:v",
               ...maps,
               "-c",
               "copy",
               ...container.flags,
               output,
            ]);
            await expectFast(output, `${video.name} with ${audio.name} in ${container.name}`);
            if (container.name === "mp4") {
               const tagged = output.replace(/\.mp4$/, "-tagged.mp4");
               await writeFile(tagged, await readFile(output));
               await appendMp4Tag(tagged, "acroclip", JSON.stringify({ version: 1, savedAt: 1, source: "Tagged Game", trigger: "shortcut" }));
               await expectFast(tagged, `${video.name} with ${audio.name} and the recorder's tag`);
               assert.equal((await probe(tagged)).tag?.source, "Tagged Game");
               const remuxed = output.replace(/\.mp4$/, "-remuxed.mkv");
               await runMedia("ffmpeg", [...ffmpegBase, "-y", "-i", output, "-map", "0", "-c", "copy", remuxed]);
               await expectFast(remuxed, `${video.name} with ${audio.name} remuxed from MP4 to Matroska`);
            }
         }
   assert.equal((await probe(join(root, "h264-aac3-mp4.mp4"))).tracks.map((track) => track.title).join(), "Master,Audio 2,Microphone");
   assert.equal((await probe(join(root, "h264-aac-keys.mp4"))).tag?.source, "Keys");

   // Container sizes that disagree with the codec configuration, as window captures with odd sizes produce.
   for (const [video, types] of [
      ["h264", ["avc1"]],
      ["hevc", ["hvc1", "hev1"]],
      ["av1", ["av01"]],
   ] as const) {
      if (!covered.has(video)) continue;
      for (const [width, height] of [
         [320, 180],
         [324, 184],
         [322, 182],
         [300, 170],
         [0, 0],
      ] as const) {
         const patched = join(root, `${video}-${width}x${height}.mp4`);
         await writeFile(patched, await readFile(join(root, `${video}-aac-mp4.mp4`)));
         await setSampleEntrySize(patched, types, width, height);
         total++;
         if (await assertSameAsFfprobe(patched, `${video} declaring ${width}x${height}`)) fast++;
      }
   }

   // Layouts that must fall back: fragments, streaming Matroska without a duration, and damage.
   const base = join(root, "h264-aac3-mp4.mp4");
   const fallbacks = [
      ["fragmented.mp4", ["-movflags", "+frag_keyframe+empty_moov"]],
      ["streaming.mkv", ["-f", "matroska", "-live", "1"]],
   ] as const;
   for (const [name, flags] of fallbacks) {
      const output = join(root, name);
      await runMedia("ffmpeg", [...ffmpegBase, "-y", "-i", base, "-map", "0", "-c", "copy", ...flags, output]);
      assert.equal(await readMediaHeader(output), undefined, `${name} needs ffprobe`);
      await assertSameAsFfprobe(output, name);
   }
   // Tables ffmpeg rejects or indexes differently, and an AAC setup its decoder refuses.
   for (const [name, box, at, value] of [
      ["oversized-sample.mp4", "stsz", 16, 0x40],
      ["broken-chunk-runs.mp4", "stsc", 15, 2],
      ["other-description.mp4", "stsc", 23, 2],
      ["oversized-uniform-samples.mp4", "stsz", 8, 0x4f],
      ["oversized-keyframe-table.mp4", "stss", 8, 0xdc],
      ["no-data-reference.mp4", "dref", 11, 0],
      ["unknown-channel-layout.mp4", "esds", 40, 0xd0],
   ] as const) {
      const damaged = await readFile(base);
      damaged[damaged.indexOf(box, 0, "latin1") + at] = value;
      const output = join(root, name);
      await writeFile(output, damaged);
      assert.equal(await readMediaHeader(output), undefined, `${name} needs ffprobe`);
      await assertSameAsFfprobe(output, name);
   }
   let random = 0x2545f491;
   const next = () => (random = (random * 1103515245 + 12345) >>> 0);
   for (const sample of ["h264-aac3-mp4.mp4", "h264-aac3-faststart.mp4", "hevc-opus3-mkv.mkv", "av1-opus-webm.webm", "h264-aac-mp4-tagged.mp4"].filter((name) =>
      existsSync(join(root, name))
   )) {
      const original = await readFile(join(root, sample));
      random = [...sample].reduce((seed, character) => (seed * 31 + character.charCodeAt(0)) >>> 0, 0x2545f491);
      for (const fraction of [0.02, 0.3, 0.97, 0.999]) {
         const cut = join(root, `cut-${fraction}-${sample}`);
         await writeFile(cut, original.subarray(0, Math.floor(original.length * fraction)));
         await assertSameAsFfprobe(cut, `${sample} cut at ${fraction}`);
      }
      // The header region decides the result, so flip bytes there and at the file's end.
      for (let round = 0; round < 12; round++) {
         const damaged = Buffer.from(original);
         for (let flip = 0; flip < 4; flip++) {
            const near = round % 2 ? damaged.length - 1 - (next() % 4096) : next() % 4096;
            damaged[Math.max(0, near)] = next() & 0xff;
         }
         const file = join(root, `damaged-${round}-${sample}`);
         await writeFile(file, damaged);
         await assertSameAsFfprobe(file, `${sample} damaged in round ${round}`);
      }
   }
   const empty = join(root, "empty.mp4");
   await writeFile(empty, "");
   assert.equal(await readMediaHeader(empty), undefined);
   assert.equal(await readMediaHeader(join(root, "missing.mp4")), undefined);
   console.log(`Media headers match ffprobe: ${fast} of ${total} generated files read in process.`);
}

/** Runs against local libraries, such as `bun tests/media-probe.ts ~/Videos`. Those files are never committed. */
async function checkRealFiles(paths: string[]) {
   const files: string[] = [];
   for (const path of paths) {
      if (!(await stat(path)).isDirectory()) files.push(path);
      else
         for (const name of await readdir(path, { recursive: true }))
            if ([".mp4", ".mov", ".m4v", ".mkv", ".webm"].includes(extname(name).toLowerCase()) && !name.split(/[\\/]/).includes(".acroclip"))
               files.push(join(path, name));
   }
   let fast = 0,
      checked = 0;
   const failures: string[] = [];
   const queue = [...files];
   await Promise.all(
      Array.from({ length: 4 }, async () => {
         for (let file = queue.shift(); file; file = queue.shift()) {
            if (!(await stat(file)).isFile()) continue;
            checked++;
            try {
               if (await assertSameAsFfprobe(file)) fast++;
            } catch (error) {
               failures.push(error instanceof Error ? error.message : String(error));
            }
         }
      })
   );
   console.log(`Real files match ffprobe: ${fast} of ${checked} read in process.`);
   assert.deepEqual(failures, []);
}

if (import.meta.main) {
   const workspace = await mkdtemp(join(tmpdir(), "acroclip-media-headers-"));
   try {
      if (process.argv.length > 2) await checkRealFiles(process.argv.slice(2));
      else await checkMediaHeaders(workspace);
   } finally {
      await rm(workspace, { recursive: true, force: true });
   }
}
