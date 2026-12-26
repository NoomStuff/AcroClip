import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { encodeShareable, ffmpegBase, flags, probe, runMedia } from "../src/main/media";
import { packetsAround, planTrim, probeTrimSource, writeTrim } from "../src/main/trim";

const seconds = 12;
const h264 = "-c:v libx264 -preset ultrafast -bf 2 -g 90 -sc_threshold 0";
const smpte170m = ",setparams=color_primaries=smpte170m:color_trc=smpte170m:colorspace=smpte170m";
interface Fixture {
   name: string;
   video?: string;
   filter?: string;
   /** Color code written over the container's own, so it disagrees with the stream. */
   containerColor?: number;
   /** Which seconds to keep, when not the usual middle. */
   keep?: [start: number, end: number];
   audioSeconds?: number;
   /** The trim starts at the keyframe before the chosen start, since nothing can be encoded in front of the next one. */
   widens?: boolean;
}
const fixtures: Fixture[] = [
   { name: "reordered.mp4" },
   { name: "reordered.mkv" },
   { name: "timecode.mp4", video: `${h264} -timecode 01:00:00:00` },
   { name: "color-conflict.mp4", filter: smpte170m, containerColor: 1 },
   { name: "open-groups.mp4", video: "-c:v libx264 -preset fast -x264-params open-gop=1:keyint=90:bframes=3:b-adapt=0:scenecut=0", widens: true },
   { name: "dark.mp4", filter: ",drawbox=color=black:t=fill", keep: [5.8, 8.5] },
   // A recorder that stops before its last reordered frame leaves the frame after it stamped at the clip's very end.
   { name: "unfinished.mp4", video: `${h264} -bsf:v noise=drop='eq(n,${seconds * 30 - 1})'`, audioSeconds: seconds - 0.1, keep: [4, seconds - 1 / 30] },
];

async function values(path: string, stream: string, entries: string, extra: string[] = []): Promise<string[]> {
   const text = await runMedia("ffprobe", ["-v", "error", ...extra, "-select_streams", stream, "-show_entries", entries, "-of", "csv=p=0", path]);
   return text
      .split(/\r?\n/)
      .map((line) => line.replace(/,$/, ""))
      .filter(Boolean);
}
const sum = (list: string[]) => list.reduce((total, value) => total + Number(value), 0);

async function makeFixture(directory: string, { name, video = h264, filter = "", containerColor, audioSeconds = seconds }: Fixture): Promise<string> {
   const path = join(directory, name);
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      ...flags("-y -f lavfi -i"),
      `testsrc2=size=320x180:rate=30${filter}`,
      ...flags(`-f lavfi -i sine=frequency=440:sample_rate=48000:duration=${audioSeconds} -t ${seconds} -pix_fmt yuv420p ${video} -c:a aac`),
      path,
   ]);
   if (containerColor !== undefined) {
      const bytes = await readFile(path);
      const box = bytes.indexOf("colrnclx");
      assert.ok(box > 0, "the fixture needs a color box");
      for (const offset of [8, 10, 12]) bytes.writeUInt16BE(containerColor, box + offset);
      await writeFile(path, bytes);
   }
   return path;
}

async function checkTrim(directory: string, fixture: Fixture): Promise<void> {
   const { name, keep: [start, end] = [4, 8.5] } = fixture;
   const source = await probeTrimSource(await makeFixture(directory, fixture));
   const [startPackets, endPackets] = await Promise.all([packetsAround(source, start), packetsAround(source, end)]);
   const plan = planTrim(source, start, end, startPackets, endPackets);
   assert.ok(plan.kind === "cut", `${name} trims`);
   assert.ok(Math.abs(plan.start - (fixture.widens ? 3 : start)) < 0.04, `${name} starts at ${plan.start}`);
   assert.ok(plan.end >= end - 0.04 && plan.end < end + 0.2, `${name} ends within a few frames of the chosen end, not at a keyframe: ${plan.end}`);
   const work = join(directory, `${name}-work`);
   await mkdir(work);
   const output = join(work, `trimmed${extname(name)}`);
   await writeTrim(source, plan, output, work);
   await runMedia("ffmpeg", ["-v", "error", "-xerror", "-i", output, "-map", "0", "-f", "null", "-"]);
   const length = plan.end - plan.start;
   assert.equal((await values(output, "v:0", "packet=pts_time")).length, Math.round(length * 30), `${name} keeps every frame in the range`);
   const audio = await values(output, "a:0", "packet=duration_time", ["-ignore_editlist", "1"]);
   const longest = Math.max(...audio.map(Number));
   assert.ok(sum(audio) <= length + 3 * longest + 0.001, `${name} stores ${(sum(audio) - length).toFixed(3)} s of audio from outside the trim`);
   const colors = new Set(await values(output, "v:0", "frame=color_space,color_primaries"));
   assert.equal(colors.size, 1, `${name} keeps one set of colors across the cuts: ${[...colors].join(" | ")}`);
}

/** Frame times survive in a clip whose frames are unevenly spaced, and a portrait clip steps down by its width. */
async function checkShareable(directory: string): Promise<void> {
   const source = join(directory, "uneven-portrait.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      ...flags("-y -f lavfi -i testsrc2=size=1080x1920:rate=60 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 4 -vf"),
      "select='mod(n,3)'",
      ...flags("-fps_mode vfr -c:v libx264 -preset ultrafast -crf 30 -c:a aac"),
      source,
   ]);
   const output = join(directory, "shareable.mp4");
   const info = await probe(source);
   await encodeShareable(source, output, join(directory, "pass"), info, 0.6, { threads: 2 });
   assert.ok((await stat(output)).size <= 600_000, "the shareable stays under its limit");
   const shared = await probe(output);
   assert.ok(
      shared.height > shared.width && [720, 540, 360].includes(shared.width),
      `a portrait clip steps down by its width, got ${shared.width}x${shared.height}`
   );
   const times = async (path: string) => (await values(path, "v:0", "packet=pts_time")).map(Number).sort((a, b) => a - b);
   const [before, after] = [await times(source), await times(output)];
   assert.equal(after.length, before.length, "every frame is kept once");
   assert.ok(
      before.every((time, index) => Math.abs(time - before[0]! - (after[index]! - after[0]!)) < 0.002),
      "frames keep their own times"
   );
}

export async function checkCuts(workspace: string): Promise<void> {
   const directory = join(workspace, "cuts");
   await mkdir(directory);
   for (const fixture of fixtures) await checkTrim(directory, fixture);
   await checkShareable(directory);
   console.log(`Trims and shareables keep frames, timing, colors and nothing from outside the cut: ${fixtures.length + 1} files.`);
}
