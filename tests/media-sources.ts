import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { CollectionService } from "../src/main/collection";
import { encodeShareable, ffmpegBase, flags, probe, runMedia } from "../src/main/media";
import { PlaybackCache } from "../src/main/playback";
import { separableSources } from "../src/main/source-tracks";
import { packetsAround, planTrim, probeTrimSource, writeSound, writeTrim } from "../src/main/trim";
import { masterTracks } from "../src/shared/source-tracks";

const seconds = 8;
const rate = 48000;
/** A tone per source, so each can be told apart in any mix. */
const tones: Record<string, number> = { Application: 300, Microphone: 1000, Music: 1700, Discord: 2900 };
const names = Object.keys(tones);

interface Layout {
   /** The sources Master is a mix of, when that isn't all of them. */
   master?: string[];
   sources?: string[];
   /** Another source that only Master holds. */
   hidden?: number;
}
/** Records like AcroClip does: Master first, then a track per source. The tones come in bursts, so a shift shows. */
export async function recordSources(path: string, { sources = names, master = sources, hidden }: Layout = {}): Promise<string> {
   const tone = (frequency: number, index: number) =>
      `sine=${frequency}:r=${rate}:d=${seconds},volume='1.6*between(mod(t+${index * 0.13},1),0,0.7)':eval=frame,aformat=channel_layouts=stereo`;
   const heard = [...sources.map((name) => tones[name]!), ...(hidden ? [hidden] : [])];
   const inMaster = [...sources.flatMap((name, index) => (master.includes(name) ? [index] : [])), ...(hidden ? [sources.length] : [])];
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      ...flags("-y -f lavfi -i"),
      `testsrc2=size=320x180:rate=30:duration=${seconds}`,
      "-filter_complex",
      [
         ...heard.map((frequency, index) => `${tone(frequency, index)},asplit[o${index}][m${index}]`),
         `${inMaster.map((index) => `[m${index}]`).join("")}amix=inputs=${inMaster.length}:normalize=0,aformat=sample_fmts=s32[master]`,
         ...heard.flatMap((_, index) => [
            ...(inMaster.includes(index) ? [] : [`[m${index}]anullsink`]),
            ...(index < sources.length ? [] : [`[o${index}]anullsink`]),
         ]),
      ].join(";"),
      ...flags("-map 0:v -map [master]"),
      ...sources.flatMap((_, index) => ["-map", `[o${index}]`]),
      ...flags("-c:v libx264 -preset ultrafast -bf 2 -g 60 -sc_threshold 0 -pix_fmt yuv420p -c:a aac -b:a 160k -metadata:s:a:0 title=Master"),
      ...sources.flatMap((name, index) => [`-metadata:s:a:${index + 1}`, `title=${name}`]),
      path,
   ]);
   return path;
}

async function decode(path: string, track: number): Promise<Int16Array> {
   const raw = `${path}.${track}.pcm`;
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-i",
      path,
      "-map",
      `0:a:${track}`,
      ...flags(`-af aresample=async=1:first_pts=0 -ac 1 -ar ${rate} -c:a pcm_s16le -f s16le`),
      raw,
   ]);
   const { buffer, byteOffset, byteLength } = await readFile(raw);
   return new Int16Array(buffer.slice(byteOffset, byteOffset + byteLength));
}
/** How loud one frequency is, from 0 to 1. */
function level(signal: Int16Array, frequency: number): number {
   let [real, imaginary] = [0, 0];
   for (const [index, value] of signal.entries()) {
      const angle = (2 * Math.PI * frequency * index) / rate;
      real += value * Math.cos(angle);
      imaginary += value * Math.sin(angle);
   }
   return (2 * Math.hypot(real, imaginary)) / signal.length / 32768;
}
/** Every track holds its own sources and nothing else, as loud as they were recorded. */
export async function assertSound(path: string, tracks: string[][], label: string): Promise<void> {
   assert.equal((await probe(path)).tracks.length, tracks.length, `${label} has ${tracks.length} audio tracks`);
   for (const [track, heard] of tracks.entries()) {
      const signal = await decode(path, track);
      for (const name of names) {
         const found = level(signal, tones[name]!);
         if (heard.includes(name)) assert.ok(found > 0.085 && found < 0.115, `${label}, track ${track} keeps ${name} at its own volume: ${found.toFixed(4)}`);
         else assert.ok(found < 0.0005, `${label}, track ${track} has no ${name} left: ${found.toFixed(5)}`);
      }
   }
}
/** The rebuilt Master matches the sources in the recording, sample for sample but for what AAC loses. MKV rounds a cut's times to 1 ms. */
async function assertInSync(recording: string, output: string, heard: string[], start: number, label: string): Promise<void> {
   const [master, ...sources] = await Promise.all([decode(output, 0), ...heard.map((name) => decode(recording, names.indexOf(name) + 1))]);
   const slack = start && output.endsWith(".mkv") ? rate / 1000 : 0;
   const mismatch = (offset: number) => {
      let [missed, total] = [0, 0];
      // The first packet of a copied track decodes without the one before it.
      for (let index = rate / 20; index < rate * 2; index++) {
         const expected = sources.reduce((sum, source) => sum + source[index + offset]!, 0);
         missed += (expected - master[index]!) ** 2;
         total += expected ** 2;
      }
      return missed / total;
   };
   const closest = Math.min(...Array.from({ length: slack * 2 + 1 }, (_, index) => mismatch(Math.round(start * rate) + index - slack)));
   assert.ok(closest < 0.01, `${label}: Master is in sync with the recording, ${(closest * 100).toFixed(2)}% off`);
}

const videoHash = (path: string) => runMedia("ffmpeg", [...ffmpegBase, "-i", path, ...flags("-map 0:v:0 -c copy -f framehash -hash md5 -")]);

async function checkContainer(directory: string, extension: string): Promise<void> {
   const path = await recordSources(join(directory, `sources${extension}`));
   const { tracks } = await probe(path);
   const sources = await separableSources(path, tracks, join(directory, "measure"));
   assert.deepEqual(
      sources.map(({ title, inMaster }) => ({ title, inMaster })),
      names.map((title) => ({ title, inMaster: true }))
   );
   const source = await probeTrimSource(path);
   for (const kept of [["Application", "Music", "Discord"], ["Application", "Discord"], ["Music"], []]) {
      const off = sources.filter((entry) => !kept.includes(entry.title)).map((entry) => entry.index);
      const sound = { master: masterTracks(sources, off), kept: sources.filter((entry) => !off.includes(entry.index)).map((entry) => entry.index) };
      const expected = kept.length ? [kept, ...kept.map((name) => [name])] : [];
      const label = `${kept.join(" and ") || "no audio"} in ${extension}`;
      const whole = join(directory, `whole-${kept.length}${extension}`);
      await writeSound(source, sound, whole);
      await assertSound(whole, expected, label);
      if (kept.length) await assertInSync(path, whole, kept, 0, label);
      assert.equal(await videoHash(whole), await videoHash(path), `${label} keeps every video packet and its time`);
      assert.deepEqual(
         (await probe(whole)).tracks.map((track) => track.title),
         kept.length ? ["Master", ...kept] : []
      );

      const [start, end] = [2.4, 6.1];
      const [startPackets, endPackets] = await Promise.all([packetsAround(source, start), packetsAround(source, end)]);
      const plan = planTrim(source, start, end, startPackets, endPackets);
      assert.ok(plan.kind === "cut");
      const work = join(directory, `cut-${kept.length}${extension}-work`);
      await mkdir(work);
      const cut = join(directory, `cut-${kept.length}${extension}`);
      await writeTrim(source, plan, cut, work, { sound });
      await assertSound(cut, expected, `trimmed ${label}`);
      if (kept.length) await assertInSync(path, cut, kept, plan.start, `trimmed ${label}`);
   }
}

/** What the player and a shareable make of the same choice. */
async function checkMixes(directory: string): Promise<void> {
   const path = await recordSources(join(directory, "mixes.mp4"));
   const info = await probe(path);
   const kept = ["Application", "Discord"];
   const sound = kept.map((name) => info.tracks.find((track) => track.title === name)!.index);
   const played = await new PlaybackCache().prepare(path, directory, sound);
   await assertSound(played, [kept], "the player's mix");
   for (const [name, tracks, heard] of [
      ["mixed", sound, kept],
      ["single", sound.slice(0, 1), kept.slice(0, 1)],
   ] as const) {
      const output = join(directory, `${name}-shareable.mp4`);
      await encodeShareable(path, output, join(directory, "pass"), { ...info, duration: 3 }, 0.5, { threads: 2, from: 2, sound: tracks });
      assert.ok((await stat(output)).size <= 500_000);
      await assertSound(output, [[...heard]], `the ${name} shareable`);
   }
   const silent = join(directory, "silent-shareable.mp4");
   await encodeShareable(path, silent, join(directory, "pass"), info, 0.5, { threads: 2, sound: [] });
   assert.equal((await probe(silent)).tracks.length, 0, "a shareable with nothing left to hear has no audio track");
}

/** Everything a trim makes from a clip loses the sources that were turned off, and the untrimmed recording can bring them back. */
async function checkLibrary(directory: string): Promise<void> {
   const root = join(directory, "library");
   await mkdir(root);
   const path = await recordSources(join(root, "Clip.mp4"));
   const recorded = await readFile(path);
   const open = async () => {
      const collection = new CollectionService();
      await collection.open(root);
      return collection;
   };
   let collection = await open();
   const { id } = collection.clips[0]!;
   const clip = () => collection.clip(id)!;
   const why = () => collection.jobs.at(-1)?.message ?? "";
   const without = (...titles: string[]) => names.filter((name) => !titles.includes(name));
   const saved = (kept: string[]) => [kept, ...kept.map((name) => [name])];
   const sources = await collection.trimSources(id);
   const off = (...titles: string[]) => sources.filter((source) => titles.includes(source.title)).map((source) => source.index);

   await collection.createShareable(id, 0.4);
   await collection.createShareable(id, 0.3, false, { start: 1, end: 4 });
   await collection.createShareable(id, 0.3, false, { start: 0, end: seconds, off: off("Music") });
   const [whole, part, quiet] = clip().shareables.map((share) => share.id);
   const share = (shareId: string | undefined) => clip().shareables.find((entry) => entry.id === shareId)!;
   await assertSound(share(whole).path, [names], "a shareable of the clip");
   await assertSound(share(quiet).path, [without("Music")], "a shareable saved without Music");

   const copy = await collection.trimClip(id, 0, seconds, "copy", off("Microphone"));
   assert.ok(copy && copy.clipId !== id, why());
   await assertSound(collection.clip(copy.clipId)!.path, saved(without("Microphone")), "a copy");
   assert.deepEqual(await readFile(path), recorded, "a copy leaves the clip alone");

   assert.equal((await collection.trimClip(id, 0, seconds, "replace", off("Microphone")))?.restored, false, why());
   await collection.runner.settled();
   await assertSound(clip().path, saved(without("Microphone")), "the clip");
   assert.equal(await videoHash(clip().path), await videoHash(clip().untrimmed!.path), "leaving a source out keeps the video as it is");
   assert.deepEqual(clip().untrimmed?.sound?.off, off("Microphone"));
   assert.equal(clip().shareables.length, 3, `every shareable is brought up to date: ${why()}`);
   await assertSound(share(whole).path, [without("Microphone")], "the synced shareable");
   await assertSound(share(part).path, [without("Microphone")], "the synced shared part");
   await assertSound(share(quiet).path, [without("Microphone", "Music")], "the synced shareable without Music");
   assert.ok(Math.abs((await probe(share(part).path)).duration - 3) < 0.1, "a shared part keeps its own seconds");
   await collection.createShareable(id, 0.3, false, { start: 2, end: 5 });
   await assertSound(clip().shareables.at(-1)!.path, [without("Microphone")], "a part shared from the untrimmed recording");

   collection = await open();
   assert.deepEqual(await collection.trimSources(id), sources, "the choice is still there after a restart");
   await collection.trimClip(id, 1.5, 6, "replace", off("Discord"));
   await collection.runner.settled();
   await assertSound(clip().path, saved(without("Discord")), "a second trim that swaps one source for another");
   await assertSound(share(whole).path, [without("Discord")], "its shareable");
   await assertSound(share(part).path, [without("Microphone", "Discord")], "a shared part, which doesn't get a source back by itself");
   await assert.rejects(collection.createShareable(id, 0.3, false, { start: 2, end: 5, off: [40] }), /tracks changed/);

   assert.equal((await collection.trimClip(id, 0, seconds, "replace"))?.restored, true, why());
   assert.deepEqual(await readFile(path), recorded, "turning everything back on restores the recording");
   await collection.runner.settled();

   // Once the untrimmed recording is gone, the clip is all there is, on its own tracks.
   await collection.trimClip(id, 0, seconds, "replace", off("Microphone"));
   await collection.runner.settled();
   await rm(clip().untrimmed!.path);
   assert.equal(await collection.trimClip(id, 0, seconds, "replace", off("Microphone")), null, "tracks picked on a lost recording aren't used on the clip");
   assert.equal(clip().untrimmed, undefined);
   const left = await collection.trimSources(id);
   assert.deepEqual(
      left.map((source) => source.title),
      without("Microphone")
   );
   await collection.trimClip(id, 0, seconds, "replace", [left[0]!.index]);
   await collection.runner.settled();
   await assertSound(clip().path, saved(without("Microphone", "Application")), "a clip that starts over");
   await assertSound(share(part).path, [["Music"]], "its shared part");

   const all = left.map((source) => source.index);
   assert.equal((await collection.trimClip(id, 0.5, 5, "replace", all))?.restored, false, why());
   await collection.runner.settled();
   await assertSound(clip().path, [], "a clip without audio");
   await assertSound(share(whole).path, [], "its shareable");
   assert.deepEqual(await collection.trimSources(id), left, "a clip without audio can get its sources back");
   await collection.trimClip(id, 0, seconds, "replace");
   await collection.runner.settled();
   await assertSound(clip().path, saved(without("Microphone")), "a clip that got its audio back");
}

/** Only a first track that proves to be the mix of the others can be made again without one of them. */
async function checkLayouts(directory: string): Promise<void> {
   const measure = async (name: string, layout: Layout) => {
      const path = await recordSources(join(directory, `${name}.mp4`), layout);
      const { tracks } = await probe(path);
      return (await separableSources(path, tracks, join(directory, "measure"))).map(({ title, inMaster }) => `${title}${inMaster ? "" : " apart"}`);
   };
   assert.deepEqual(await measure("one-source", { sources: ["Application"] }), ["Application"], "one source can be left out too");
   assert.deepEqual(await measure("hidden", { hidden: 700 }), [], "a Master with a sound that no track has can't be made again");
   assert.deepEqual(
      await measure("apart", { master: ["Application", "Music", "Discord"] }),
      ["Application", "Microphone apart", "Music", "Discord"],
      "a source that was never in Master stays out of it"
   );
}

export async function checkSources(workspace: string): Promise<void> {
   const checks = {
      mp4: (path: string) => checkContainer(path, ".mp4"),
      mkv: (path: string) => checkContainer(path, ".mkv"),
      checkMixes,
      checkLibrary,
      checkLayouts,
   };
   await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
         const directory = join(workspace, `sources-${name}`);
         await mkdir(directory);
         await check(directory);
      })
   );
   console.log("Sources left out of a clip are gone from every track, and the kept ones stay in sync at their own volume.");
}
