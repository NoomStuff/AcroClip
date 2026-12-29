import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rename, rm, stat, symlink, realpath, readdir, open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { CollectionService } from "../src/main/collection";
import { withinRoot } from "../src/main/file-ops";
import { fileIdentity } from "../src/main/file-ops";
import { PlaybackCache } from "../src/main/playback";
import {
   createKeyframeStrip,
   createThumbnail,
   ffmpegBase,
   keyframeStripColumns,
   keyframeStripFrames,
   loudnessEnvelope,
   probe,
   runMedia,
} from "../src/main/media";
import { checkCuts } from "./media-cuts";
import { checkSources } from "./media-sources";
import { checkMediaHeaders } from "./media-probe";

const workspace = await realpath(await mkdtemp(join(tmpdir(), "acroclip-media-")));
const root = join(workspace, "collection");
const external = join(workspace, "external");
await mkdir(join(root, "Existing game"), { recursive: true });
await mkdir(external);
let original = join(root, "Existing game", "moment.mp4");
try {
   await checkMediaHeaders(workspace);
   await checkCuts(workspace);
   await checkSources(workspace);
   const thumbnailRoot = join(workspace, "thumbnail-proof");
   await mkdir(thumbnailRoot);
   const colored = join(thumbnailRoot, "colored.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=160x90:r=10:d=5",
      "-vf",
      "drawbox=color=blue:t=fill:enable='gte(t,3)',drawbox=color=black:t=fill:enable='gte(t,4.5)'",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "10",
      "-keyint_min",
      "10",
      "-sc_threshold",
      "0",
      colored,
   ]);
   const checkColor = async (image: string, color: "blue" | "red" | "black") => {
      const [red, green, blue] = await sharp(image).resize(1, 1).removeAlpha().toColourspace("srgb").raw().toBuffer();
      assert.ok(red !== undefined && green !== undefined && blue !== undefined);
      assert.ok(
         color === "blue" ? blue > 200 && red < 40 && green < 40 : color === "red" ? red > 200 && green < 40 && blue < 40 : red < 20 && green < 20 && blue < 20,
         `${color} pixels expected in ${image}`
      );
   };
   for (const format of ["mp4", "mkv", "ts", "streaming.mkv"]) {
      const file = format === "mp4" ? colored : join(thumbnailRoot, `colored.${format}`);
      if (format !== "mp4")
         await runMedia("ffmpeg", [
            ...ffmpegBase,
            "-y",
            "-i",
            colored,
            "-c",
            "copy",
            ...(format === "ts" ? ["-output_ts_offset", "30"] : format === "streaming.mkv" ? ["-f", "matroska", "-live", "1"] : []),
            file,
         ]);
      const thumbnail = join(thumbnailRoot, `${format}.jpg`);
      await createThumbnail(file, thumbnail, (await probe(file)).duration);
      await checkColor(thumbnail, "blue");
   }
   const recorded = join(thumbnailRoot, "recorded.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x00A000:s=1280x720:r=10:d=2",
      "-vf",
      "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-colorspace",
      "bt709",
      "-color_range",
      "tv",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      recorded,
   ]);
   const recordedImages = ["recorded.jpg", "recorded-cover.jpg", "recorded-strip.jpg"].map((name) => join(thumbnailRoot, name));
   await createThumbnail(recorded, recordedImages[0]!, 2);
   await createThumbnail(recorded, recordedImages[1]!, 2, { at: 1 });
   await createKeyframeStrip(recorded, recordedImages[2]!, 2);
   for (const image of recordedImages) {
      const [red, green, blue] = await sharp(image).resize(1, 1).removeAlpha().toColourspace("srgb").raw().toBuffer();
      assert.ok(red! < 5 && Math.abs(green! - 160) < 5 && blue! < 5, `${image} keeps the video's green, got ${red}, ${green}, ${blue}`);
   }
   const finalFrame = join(thumbnailRoot, "final-frame.jpg");
   await runMedia("ffmpeg", [...ffmpegBase, "-y", "-ss", "4.8", "-i", colored, "-frames:v", "1", "-pix_fmt", "yuvj420p", finalFrame]);
   await checkColor(finalFrame, "black");
   const textureSpread = async (image: string) => (await sharp(image).greyscale().stats()).channels[0]!.stdev;
   for (const [name, ending] of [
      ["fade-to-black", "drawbox=color=black:t=fill:enable='gte(t,6)'"],
      ["loading-screen", "drawbox=color=black:t=fill:enable='gte(t,4)',drawbox=x=70:y=40:w=20:h=10:color=white:t=fill:enable='gte(t,4)'"],
   ] as const) {
      const file = join(thumbnailRoot, `${name}.mp4`);
      await runMedia("ffmpeg", [
         ...ffmpegBase,
         "-y",
         "-f",
         "lavfi",
         "-i",
         "testsrc2=s=160x90:r=10:d=10",
         "-vf",
         ending,
         "-c:v",
         "libx264",
         "-preset",
         "ultrafast",
         "-g",
         "10",
         "-keyint_min",
         "10",
         "-sc_threshold",
         "0",
         file,
      ]);
      const lastFrame = join(thumbnailRoot, `${name}-end.jpg`);
      await runMedia("ffmpeg", [...ffmpegBase, "-y", "-ss", "9", "-i", file, "-frames:v", "1", "-pix_fmt", "yuvj420p", lastFrame]);
      assert.ok((await textureSpread(lastFrame)) < 40, `${name} ends on a flat frame`);
      const thumbnail = join(thumbnailRoot, `${name}.jpg`);
      await createThumbnail(file, thumbnail, (await probe(file)).duration);
      assert.ok((await textureSpread(thumbnail)) > 40, `${name} thumbnail shows the scene before the ending`);
   }
   const longGop = join(thumbnailRoot, "long-gop.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-i",
      colored,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "1000",
      "-keyint_min",
      "1000",
      "-sc_threshold",
      "0",
      longGop,
   ]);
   const longThumbnail = join(thumbnailRoot, "long-gop.jpg");
   await createThumbnail(longGop, longThumbnail, 5);
   await checkColor(longThumbnail, "red");
   const short = join(thumbnailRoot, "short.mp4");
   await runMedia("ffmpeg", [...ffmpegBase, "-y", "-i", colored, "-t", "0.2", "-c", "copy", short]);
   const shortThumbnail = join(thumbnailRoot, "short.jpg");
   await createThumbnail(short, shortThumbnail, (await probe(short)).duration);
   await checkColor(shortThumbnail, "red");
   const fallbackThumbnail = join(thumbnailRoot, "fallback.jpg");
   const corruptTail = join(thumbnailRoot, "corrupt-tail.mp4");
   await copyFile(colored, corruptTail);
   const packets = JSON.parse(
      await runMedia("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pos,size,flags", "-of", "json", colored])
   ) as { packets: Array<{ pos: string; size: string; flags: string }> };
   const lastKeyframe = packets.packets.filter((packet) => packet.flags.includes("K")).at(-1)!;
   const packetSize = Number(lastKeyframe.size),
      packetOffset = Number(lastKeyframe.pos);
   assert.ok(
      Number.isSafeInteger(packetSize) &&
         packetSize > 0 &&
         Number.isSafeInteger(packetOffset) &&
         packetOffset >= 0 &&
         packetOffset + packetSize <= (await stat(corruptTail)).size
   );
   const damagedVideo = await open(corruptTail, "r+");
   try {
      await damagedVideo.write(Buffer.alloc(packetSize), 0, packetSize, packetOffset);
   } finally {
      await damagedVideo.close();
   }
   await createThumbnail(corruptTail, fallbackThumbnail, 5);
   await checkColor(fallbackThumbnail, "red");
   const protectedIdentity = await fileIdentity(colored);
   await assert.rejects(createThumbnail(colored, colored, 5), /overwrite its source/);
   assert.equal(await fileIdentity(colored), protectedIdentity);
   const migrationRoot = join(workspace, "thumbnail-migration");
   await mkdir(join(migrationRoot, ".acroclip", "thumbnails"), { recursive: true });
   const migrationVideo = join(migrationRoot, "Moment.mp4");
   await copyFile(colored, migrationVideo);
   const migrationIdentity = await fileIdentity(migrationVideo);
   const legacyThumbnail = join(migrationRoot, ".acroclip", "thumbnails", `${migrationIdentity}.last-keyframe-v1.jpg`);
   await copyFile(fallbackThumbnail, legacyThumbnail);
   const migration = new CollectionService();
   await migration.open(migrationRoot);
   await migration.previews.thumbnailsSettled();
   const migratedThumbnail = fileURLToPath(migration.clips[0]!.thumbnail);
   assert.ok(migratedThumbnail.endsWith(".content-frame-v2.jpg"));
   await checkColor(migratedThumbnail, "blue");
   await assert.rejects(stat(legacyThumbnail), { code: "ENOENT" });
   const generatedAt = (await stat(migratedThumbnail)).mtimeMs;
   const migrationReopened = new CollectionService();
   await migrationReopened.open(migrationRoot);
   await migrationReopened.previews.thumbnailsSettled();
   assert.equal((await stat(migratedThumbnail)).mtimeMs, generatedAt, "the migrated thumbnail is reused on reopen");
   const completedRecording = await migration.registerRecording(migrationVideo, "Completed notification fixture");
   await checkColor(fileURLToPath(completedRecording.thumbnail), "blue");
   assert.equal(fileURLToPath(completedRecording.thumbnail), migratedThumbnail, "save completion exposes the library's near-end thumbnail");
   assert.equal(await fileIdentity(migrationVideo), migrationIdentity, "thumbnail migration never modifies the video");

   const migrationClip = migration.clips[0]!;
   const strip = await migration.keyframeStrip(migrationClip.id);
   assert.ok(strip, "a strip is made for an available clip");
   assert.equal(strip.frames, keyframeStripFrames(5));
   assert.equal(strip.columns, 5, "a short clip fits one row");
   const stripFile = fileURLToPath(strip.url);
   assert.ok(stripFile.includes(join(".acroclip", "thumbnails")), "strips live beside the thumbnails");
   const stripInfo = await sharp(stripFile).metadata();
   assert.equal(stripInfo.height, 240);
   const tileWidth = Math.floor(stripInfo.width! / strip.columns);
   assert.ok(Math.abs(tileWidth - 426) <= 2, `16:9 tiles, got ${tileWidth}px`);
   const tile = async (index: number) => {
      const output = join(migrationRoot, `tile-${index}.png`);
      await sharp(stripFile)
         .extract({ left: index * tileWidth + 8, top: 8, width: tileWidth - 16, height: 224 })
         .toFile(output);
      return output;
   };
   await checkColor(await tile(0), "red");
   await checkColor(await tile(2), "red");
   await checkColor(await tile(3), "blue");
   await checkColor(await tile(4), "blue");
   const stripMade = (await stat(stripFile)).mtimeMs;
   assert.deepEqual(await migration.keyframeStrip(migrationClip.id), strip, "a second hover reuses the strip");
   assert.equal((await stat(stripFile)).mtimeMs, stripMade);
   assert.equal(await fileIdentity(migrationVideo), migrationIdentity, "making a strip never modifies the video");

   const wrapped = join(thumbnailRoot, "wrapped.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x180:r=10:d=6",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x180:r=10:d=6",
      "-filter_complex",
      "[0:v][1:v]concat=n=2:v=1:a=0",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "10",
      wrapped,
   ]);
   const wrappedStrip = join(thumbnailRoot, "wrapped-strip.jpg");
   const wrappedFrames = keyframeStripFrames(12);
   assert.equal(wrappedFrames, 12);
   assert.equal(keyframeStripColumns(wrappedFrames), 8);
   await createKeyframeStrip(wrapped, wrappedStrip, 12, wrappedFrames);
   const wrappedInfo = await sharp(wrappedStrip).metadata();
   assert.equal(wrappedInfo.height, 480, "two rows of 240 px");
   const cell = async (index: number) => {
      const output = join(thumbnailRoot, `cell-${index}.png`);
      const width = Math.floor(wrappedInfo.width! / 8);
      await sharp(wrappedStrip)
         .extract({ left: (index % 8) * width + 8, top: Math.floor(index / 8) * 240 + 8, width: width - 16, height: 224 })
         .toFile(output);
      return output;
   };
   await checkColor(await cell(5), "red");
   await checkColor(await cell(6), "blue");
   await checkColor(await cell(8), "blue");
   await checkColor(await cell(11), "blue");

   const fillRoot = join(workspace, "strip-fill");
   const fillStrips = join(fillRoot, ".acroclip", "thumbnails");
   await mkdir(fillStrips, { recursive: true });
   await copyFile(colored, join(fillRoot, "Short.mp4"));
   await copyFile(wrapped, join(fillRoot, "Wrapped.mp4"));
   const orphan = join(fillStrips, `${"a".repeat(64)}.keyframes-v2-5.jpg`);
   const outdated = join(fillStrips, `${await fileIdentity(colored)}.keyframes-v1-5.jpg`);
   const unrelated = join(fillStrips, "notes.jpg");
   for (const file of [orphan, outdated, unrelated]) await writeFile(file, "old strip");
   const filling = new CollectionService({ backgroundStrips: true });
   await filling.open(fillRoot);
   const expected = [`${await fileIdentity(colored)}.keyframes-v2-5.jpg`, `${await fileIdentity(wrapped)}.keyframes-v2-12.jpg`];
   const fillStarted = Date.now();
   while (!expected.every((name) => existsSync(join(fillStrips, name)))) {
      assert.ok(Date.now() - fillStarted < 60_000, "the fill makes a strip for every clip");
      await delay(200);
   }
   assert.ok(!existsSync(orphan) && !existsSync(outdated), "strips for unknown files and old layouts are removed");
   assert.ok(existsSync(unrelated), "other files in the folder are left alone");
   const measuredStarted = Date.now();
   for (const name of ["Short.mp4", "Wrapped.mp4"]) {
      while ((await filling.storedLoudness(join(fillRoot, name)))?.levels === undefined) {
         assert.ok(Date.now() - measuredStarted < 60_000, `the fill measures the loudness of ${name}`);
         await delay(200);
      }
   }
   await filling.previews.flushLoudness();
   assert.ok(existsSync(join(fillStrips, "loudness-v1.json")), "measured loudness is kept with the thumbnails");
   const filledTile = join(fillRoot, "first-tile.png");
   await sharp(join(fillStrips, expected[1]!)).extract({ left: 8, top: 8, width: 400, height: 224 }).toFile(filledTile);
   await checkColor(filledTile, "red");

   const burst = join(thumbnailRoot, "burst.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=160x90:r=10:d=5",
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='0.01*sin(2*PI*200*t)+if(between(t,2,3),0.8*sin(2*PI*440*t),0)':s=48000:d=5",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-shortest",
      burst,
   ]);
   const levels = await loudnessEnvelope(burst, 5, 50);
   assert.ok(levels.length >= 48 && levels.length <= 51, `about one level per bucket, got ${levels.length}`);
   const loudest = levels.indexOf(Math.max(...levels));
   assert.ok(loudest >= 19 && loudest <= 30, `the burst peaks between 2 and 3 s, got bucket ${loudest}`);
   assert.ok(levels[5]! < levels[loudest]! - 0.3 && levels[40]! < levels[loudest]! - 0.3, "quiet stretches stay low");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=48000",
      "-t",
      "8",
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-map",
      "2:a",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-c:a",
      "aac",
      "-metadata:s:a:0",
      "title=Master",
      "-metadata:s:a:1",
      "title=Microphone",
      original,
   ]);
   const streaming = join(workspace, "streaming.mkv");
   await runMedia("ffmpeg", [...ffmpegBase, "-y", "-i", original, "-map", "0:v:0", "-c:v", "copy", "-f", "matroska", "-live", "1", streaming]);
   const streamingInfo = await probe(streaming);
   assert.ok(Math.abs(streamingInfo.duration - 8) < 0.1, "Streaming Matroska without a declared duration remains playable");
   const streamingCache = join(workspace, "streaming-playback");
   await mkdir(streamingCache);
   const streamingPlayback = await new PlaybackCache().prepare(streaming, streamingCache);
   assert.notEqual(streamingPlayback, streaming, "Playback repairs missing container duration in a disposable copy");
   const repairedStreaming = await probe(streamingPlayback);
   assert.equal(repairedStreaming.durationFromPackets, undefined, "Playback copy declares its duration for browser seeking");
   assert.ok(Math.abs(repairedStreaming.duration - 8) < 0.1);
   const cancellationSource = join(workspace, "playback-pcm.mkv");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-stream_loop",
      "9",
      "-i",
      original,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-c:v",
      "copy",
      "-c:a",
      "pcm_s16le",
      cancellationSource,
   ]);
   const cancellationIdentity = await fileIdentity(cancellationSource);
   const cancellationCache = join(workspace, "cancelled-playback");
   await mkdir(cancellationCache);
   const playbackQueue = new PlaybackCache();
   const controller = new AbortController();
   let preparationFinished = false;
   const preparing = playbackQueue.prepare(cancellationSource, cancellationCache, undefined, { signal: controller.signal });
   void preparing.then(
      () => {
         preparationFinished = true;
      },
      () => {
         preparationFinished = true;
      }
   );
   const cancellation = assert.rejects(preparing, /Cancelled/);
   const deadline = Date.now() + 15000;
   while (!(await readdir(cancellationCache)).some((name) => name.includes(".mp4."))) {
      assert.ok(!preparationFinished && Date.now() < deadline, "Real playback conversion must begin before cancellation");
      await delay(2);
   }
   controller.abort();
   await cancellation;
   assert.equal(
      await playbackQueue.prepare(original, cancellationCache),
      original,
      "A directly playable clip opens without waiting for cancelled conversion cleanup"
   );
   const cleanupDeadline = Date.now() + 15000;
   while ((await readdir(cancellationCache)).length) {
      assert.ok(Date.now() < cleanupDeadline, "Cancelled playback leaves no published or partial copies");
      await delay(10);
   }
   assert.deepEqual(await fileIdentity(cancellationSource), cancellationIdentity, "Cancellation leaves the user's source unchanged");
   const formats = join(workspace, "formats");
   const formatCache = join(workspace, "format-playback");
   await mkdir(formats);
   await mkdir(formatCache);
   const formatPlayback = new PlaybackCache();
   const remuxed = async (name: string, args: string[]) => {
      const file = join(formats, name);
      await runMedia("ffmpeg", [...ffmpegBase, "-y", "-i", original, ...args, file]);
      return file;
   };
   for (const name of ["direct.mkv", "direct.mov", "direct.3gp"]) {
      const file = await remuxed(name, name.endsWith(".3gp") ? ["-map", "0:v:0", "-map", "0:a:0", "-c", "copy"] : ["-map", "0", "-c", "copy"]);
      assert.equal(await formatPlayback.prepare(file, formatCache), file, `${name} plays without a prepared copy`);
   }
   const compatibleCopy = await formatPlayback.prepare(original, formatCache, undefined, { compatible: true });
   assert.notEqual(compatibleCopy, original, "An original the player failed to decode gets a prepared copy");
   assert.equal((await probe(compatibleCopy)).videoCodec, "h264");
   for (const [name, args] of [
      ["pcm.mov", ["-map", "0", "-c:v", "copy", "-c:a", "pcm_s16le"]],
      ["stream.ts", ["-map", "0", "-c", "copy"]],
      ["broadcast.m2ts", ["-map", "0", "-c", "copy"]],
      ["legacy.flv", ["-map", "0:v:0", "-map", "0:a:0", "-c", "copy"]],
      ["capture.avi", ["-map", "0", "-c:v", "mjpeg", "-q:v", "5", "-c:a", "pcm_s16le"]],
   ] as const) {
      const file = await remuxed(name, [...args]);
      const source = await probe(file);
      const prepared = await formatPlayback.prepare(file, formatCache);
      assert.notEqual(prepared, file, `${name} plays from a prepared copy`);
      const result = await probe(prepared);
      assert.equal(result.videoCodec, "h264", `${name} copy has playable video`);
      assert.deepEqual(
         result.tracks.map((track) => [track.codec, track.title]),
         source.tracks.map((track) => ["aac", track.title]),
         `${name} copy keeps every audio track and its title for in-player switching`
      );
      assert.ok(Math.abs(result.duration - source.duration) < 0.25, `${name} copy keeps the full clip`);
      await runMedia("ffmpeg", [...ffmpegBase, "-i", prepared, "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"]);
   }
   assert.equal(
      await formatPlayback.prepare(join(formats, "stream.ts"), formatCache),
      await formatPlayback.prepare(join(formats, "stream.ts"), formatCache),
      "Prepared copies are reused"
   );
   const before = await fileIdentity(original);
   const registrationRoot = join(workspace, "registration");
   await mkdir(registrationRoot);
   const publishedSources: string[] = [];
   const registering = new CollectionService({
      onChange: () => publishedSources.push(...registering.clips.map((entry) => entry.source)),
   });
   await registering.open(registrationRoot);
   const savedRecording = join(registrationRoot, "saved.mp4");
   await copyFile(original, savedRecording);
   const registered = await registering.registerRecording(savedRecording, "Recorded fixture");
   assert.equal(registered.source, "Recorded fixture");
   assert.ok(publishedSources.length > 0);
   assert.ok(
      publishedSources.every((source) => source === "Recorded fixture"),
      "registration never publishes a temporary Unknown source"
   );
   await writeFile(join(root, "not-a-video.mp4"), "invalid media");
   await copyFile(original, join(external, "external.mp4"));
   try {
      await symlink(external, join(root, "linked-outside"), process.platform === "win32" ? "junction" : "dir");
   } catch {
      console.log("Symlink creation unavailable; symlink test skipped.");
   }
   const service = new CollectionService();
   await service.open(root);
   await service.previews.thumbnailsSettled();
   const folderProofRoot = join(workspace, "folder-operations");
   await mkdir(join(folderProofRoot, "Source", "Nested"), { recursive: true });
   await copyFile(original, join(folderProofRoot, "Source", "Nested", "moment.mp4"));
   await writeFile(join(folderProofRoot, "Source", "notes.txt"), "unsupported files belong to the folder");
   const folderProof = new CollectionService();
   await folderProof.open(folderProofRoot);
   const folderClip = folderProof.clips[0]!;
   await folderProof.createCategory("Folder move");
   const folderCategory = folderProof.categories[0]!.id;
   await folderProof.tagClips([folderClip.id], folderCategory, true);
   await folderProof.edits.createFolder("", "Destination");
   await folderProof.edits.renameFolder("Source", "Renamed");
   await folderProof.edits.moveFolder("Renamed", "Destination");
   assert.equal(await folderProof.edits.moveClips([folderClip.id], "Destination"), 1);
   const folderReopened = new CollectionService();
   await folderReopened.open(folderProofRoot);
   const folderMovedClip = folderReopened.clips.find((clip) => clip.id === folderClip.id)!;
   assert.equal(await fileIdentity(folderMovedClip.path), before);
   assert.deepEqual(folderMovedClip.categories, [folderCategory]);
   assert.equal((await probe(folderMovedClip.path)).tracks.length, 2);
   await runMedia("ffmpeg", ["-v", "error", "-i", folderMovedClip.path, "-f", "null", "-"]);
   assert.equal(await readFile(join(folderProofRoot, "Destination", "Renamed", "notes.txt"), "utf8"), "unsupported files belong to the folder");
   const trashedFolder = await folderReopened.edits.inspectFolder("Destination/Renamed");
   await folderReopened.edits.trashFolder("Destination/Renamed", trashedFolder.fingerprint, (path) => rename(path, join(workspace, "trashed-folder")));
   assert.equal(await readFile(join(workspace, "trashed-folder", "notes.txt"), "utf8"), "unsupported files belong to the folder");
   assert.equal(service.clips.length, 1, "scan includes existing ordinary videos and ignores broken/symlinked files");
   const clip = service.clips[0];
   assert.ok(clip);
   assert.equal(clip.tracks.length, 2);
   assert.ok(clip.thumbnail);
   await service.createCategory("Best moments");
   await service.createCategory("Funny");
   await service.tagClips([clip.id], service.categories[0]!.id, true);
   await service.tagClips([clip.id], service.categories[1]!.id, true);
   assert.equal(service.clips[0]?.categories.length, 2);
   await service.deleteCategory(service.categories[0]?.id ?? "");
   assert.equal(service.clips.length, 1, "category deletion never deletes the video");
   assert.equal(service.clips[0]?.categories.length, 1);
   await service.edits.renameClip(clip.id, "A better display name");
   original = join(root, "Existing game", "A better display name.mp4");
   assert.equal(service.clips[0]?.name, "A better display name");
   assert.equal(await fileIdentity(original), before);

   const foreignFolder = join(root, "shareables");
   await mkdir(foreignFolder);
   const foreign = join(foreignFolder, "my-existing-file.mp4");
   await copyFile(original, foreign);
   await service.refresh();
   assert.equal(service.clips.length, 2, "unowned shareables folder is scanned rather than silently hidden");
   await service.createShareable(clip.id, 1);
   assert.equal(service.jobs.at(-1)?.state, "failed");
   assert.match(service.jobs.at(-1)?.message ?? "", /didn't make/);
   assert.equal(await fileIdentity(foreign), before, "conflict preserves unrelated files");
   await rename(foreignFolder, join(root, "other-videos"));
   await service.refresh();
   await service.createShareable(clip.id, 1);
   assert.equal(service.jobs.at(-1)?.state, "complete", service.jobs.at(-1)?.message ?? "Export did not complete");
   const share = service.clips.find((entry) => entry.id === clip.id)?.shareables[0];
   assert.ok(share);
   assert.ok(share.relativePath.replaceAll("\\", "/").startsWith("shareables/Existing game/"));
   assert.ok((await stat(share.path)).size <= 1_000_000);
   const shareIdentity = await fileIdentity(share.path);
   const renamedShare = join(root, "shareables", "Existing game", `Renamed group-1MB-${share.id.slice(0, 8)}.mp4`);
   await copyFile(share.path, renamedShare);
   await assert.rejects(service.edits.renameClip(clip.id, "Renamed group"), /already exists/);
   assert.equal(await fileIdentity(original), before, "shareable collision preserves the clip");
   assert.equal(await fileIdentity(share.path), shareIdentity, "shareable collision preserves the shareable");
   await assert.rejects(stat(join(root, "Existing game", "Renamed group.mp4")), /ENOENT/, "collision removes the prepared clip destination");
   await rm(renamedShare);
   await service.edits.renameClip(clip.id, "Renamed group");
   assert.equal(await fileIdentity(renamedShare), shareIdentity, "group rename preserves real shareable bytes");
   assert.equal(service.clips.find((entry) => entry.id === clip.id)?.shareables[0]?.path, renamedShare);
   assert.deepEqual(await service.edits.filesForDeletion({ id: clip.id, scope: "shareables" }), [renamedShare], "bulk shareable deletion excludes the clip");
   assert.deepEqual(
      new Set(await service.edits.filesForDeletion({ id: clip.id })),
      new Set([join(root, "Existing game", "Renamed group.mp4"), renamedShare]),
      "clip deletion includes its shareables"
   );
   await service.edits.renameClip(clip.id, "A better display name");
   assert.equal(await fileIdentity(original), before);
   assert.equal(await fileIdentity(share.path), shareIdentity);

   const info = await probe(share.path);
   assert.equal(info.tracks.length, 1, "shareable keeps only the master track");
   assert.ok(Math.abs(info.duration - clip.duration) < 0.25, "shareable retains full clip duration");
   assert.equal(await fileIdentity(original), before, "export does not modify original bytes");
   await runMedia("ffmpeg", [...ffmpegBase, "-i", share.path, "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"]);
   const previews = await Promise.all(Array.from({ length: 4 }, () => service.playback(original, clip.tracks[1]?.index)));
   const playback = previews[0]!;
   assert.ok(
      previews.every((url) => url === playback),
      "concurrent track selections share a completed playback copy"
   );
   assert.ok(playback.includes("playback"), "isolated-track preview uses a separate cached file");
   assert.equal((await readdir(join(root, ".acroclip", "playback"))).length, 1, "concurrent preparation leaves one copy and no temporary files");
   const playbackInfo = await probe(fileURLToPath(playback));
   assert.equal(playbackInfo.tracks.length, 1, "track preview contains only the requested audio stream");
   assert.ok(Math.abs(playbackInfo.duration - clip.duration) < 0.25, "track preview preserves clip duration");
   const audioPackets = (path: string, stream: string) =>
      runMedia("ffprobe", [
         "-v",
         "error",
         "-select_streams",
         stream,
         "-show_packets",
         "-show_data_hash",
         "sha256",
         "-show_entries",
         "packet=data_hash",
         "-of",
         "csv=p=0",
         path,
      ]);
   assert.equal(
      await audioPackets(fileURLToPath(playback), "a:0"),
      await audioPackets(original, "a:1"),
      "compatible single-track playback preserves encoded audio packets instead of encoding them again"
   );
   await runMedia("ffmpeg", [...ffmpegBase, "-i", fileURLToPath(playback), "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null"]);
   const previewAudio = join(workspace, "preview-audio.pcm");
   await runMedia("ffmpeg", [...ffmpegBase, "-i", fileURLToPath(playback), "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", previewAudio]);
   const samples = await readFile(previewAudio);
   let crossings = 0;
   const startSample = 12000;
   const endSample = Math.floor(samples.length / 2) - 12000;
   for (let sample = startSample; sample < endSample; sample++) {
      if (samples.readInt16LE(sample * 2) <= 0 && samples.readInt16LE((sample + 1) * 2) > 0) crossings++;
   }
   const frequency = crossings / ((endSample - startSample) / 48000);
   assert.ok(Math.abs(frequency - 880) < 3, `selected-track playback must contain the 880 Hz microphone tone, received ${frequency.toFixed(1)} Hz`);
   const selectedAudio = clip.tracks.map((track) => track.index);
   const mixed = await service.playback(original, selectedAudio);
   assert.equal(await service.playback(original, [...selectedAudio].reverse()), mixed, "track order shares the same mixed playback cache");
   await assert.rejects(service.playback(original, []), /at least one/);
   await assert.rejects(service.playback(original, [63]), /no longer available/);
   const mixedInfo = await probe(fileURLToPath(mixed));
   assert.equal(mixedInfo.tracks.length, 1, "chosen tracks mix into one synchronized playback stream");
   assert.ok(Math.abs(mixedInfo.duration - clip.duration) < 0.25, "mixed playback retains the complete clip");
   const mixedAudio = join(workspace, "mixed-audio.pcm");
   await runMedia("ffmpeg", [...ffmpegBase, "-i", fileURLToPath(mixed), "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", mixedAudio]);
   const mixedSamples = await readFile(mixedAudio);
   for (const tone of [440, 880]) {
      let sine = 0,
         cosine = 0;
      const count = 48000;
      for (let index = 0; index < count; index++) {
         const value = mixedSamples.readInt16LE((index + 12000) * 2) / 32768;
         const phase = (2 * Math.PI * tone * index) / 48000;
         sine += value * Math.sin(phase);
         cosine += value * Math.cos(phase);
      }
      const amplitude = (2 * Math.hypot(sine, cosine)) / count;
      assert.ok(amplitude > 0.04 && amplitude < 0.09, `mixed playback contains normalized ${tone} Hz audio, received amplitude ${amplitude}`);
   }
   assert.equal(await fileIdentity(original), before, "audio preview mixing leaves the clip unchanged");
   const collision = join(root, "Existing game", "Collision.mp4");
   await copyFile(original, collision);
   await assert.rejects(service.edits.renameClip(clip.id, "Collision"), /already exists/);
   assert.equal(await fileIdentity(original), before);
   assert.equal(await fileIdentity(collision), before);
   await rm(collision);

   let cancelledId = "";
   const cancelling = new CollectionService({
      onJob: (job) => {
         if (job.state === "running") {
            cancelledId = job.id;
            cancelling.runner.cancel(job.id);
         }
      },
   });
   await cancelling.open(root);
   await cancelling.createShareable(clip.id, 0.5);
   assert.ok(cancelledId);
   assert.equal(cancelling.jobs.at(-1)?.state, "cancelled");
   assert.equal(await fileIdentity(original), before);

   const primary = join(root, ".acroclip", "collection.json");
   await copyFile(primary, `${primary}.bak`);
   await writeFile(primary, "broken metadata");
   const recovered = new CollectionService();
   await recovered.open(root);
   assert.ok(recovered.warnings.some((warning) => warning.includes("restored from its backup")));
   assert.equal(recovered.clips.find((entry) => entry.id === clip.id)?.shareables.length, 1);

   const moved = join(workspace, "moved-collection");
   await rename(root, moved);
   const reopened = new CollectionService();
   await reopened.open(moved);
   const movedClip = reopened.clips.find((entry) => entry.id === clip.id);
   assert.ok(movedClip);
   assert.equal(movedClip.shareables.length, 1, "relative paths preserve whole-folder moves");
   assert.equal(movedClip.categories.length, 1);
   const relocated = join(moved, "Existing game", "renamed-file.mp4");
   await rename(movedClip.path, relocated);
   await reopened.refresh();
   assert.equal(reopened.clips.find((entry) => entry.id === clip.id)?.path, relocated, "external rename retains verified identity");
   const deleteFiles = await reopened.edits.filesForDeletion({ id: clip.id, shareableId: movedClip.shareables[0]?.id });
   assert.equal(deleteFiles.length, 1);
   assert.ok(deleteFiles[0]?.includes("shareables"));
   assert.equal(await fileIdentity(relocated), before);

   const movedMetadataPath = join(moved, ".acroclip", "collection.json");
   const metadata = JSON.parse(await readFile(movedMetadataPath, "utf8")) as { clips: { id: string; relativePath: string; absolutePath: string }[] };
   const linkToOutside = metadata.clips.find((entry) => entry.id === clip.id);
   assert.ok(linkToOutside);
   linkToOutside.relativePath = "missing.mp4";
   linkToOutside.absolutePath = join(external, "external.mp4");
   await rename(relocated, join(external, "moved-original.mp4"));
   await writeFile(movedMetadataPath, JSON.stringify(metadata));
   const outsideRecovery = new CollectionService();
   await outsideRecovery.open(moved);
   const remaining = await outsideRecovery.edits.filesForDeletion({ id: clip.id });
   assert.ok(
      remaining.every((path) => path.startsWith(moved)),
      "verified absolute fallback outside root never grants deletion ownership"
   );
   assert.equal(await fileIdentity(join(external, "external.mp4")), before);

   await writeFile(movedMetadataPath, "broken");
   await writeFile(`${movedMetadataPath}.bak`, "also broken");
   const damaged = new CollectionService();
   await damaged.open(moved);
   assert.ok(damaged.clips.length > 0, "damaged metadata never makes ordinary videos inaccessible");
   await assert.rejects(damaged.createCategory("Do not overwrite recovery data"), /collection info is damaged/);
   assert.equal(await readFile(movedMetadataPath, "utf8"), "broken", "unrecoverable metadata remains untouched");

   const taggedRoot = join(workspace, "tagged-collection");
   await mkdir(taggedRoot);
   const tag = { version: 1, savedAt: 1_700_000_000_000, source: "Demo game", application: { id: "a".repeat(64), name: "Demo game" } };
   const untagged = join(external, "moved-original.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-i",
      untagged,
      "-c",
      "copy",
      "-movflags",
      "+use_metadata_tags",
      "-metadata",
      `acroclip=${JSON.stringify(tag)}`,
      join(taggedRoot, "Untitled.mp4"),
   ]);
   await writeFile(join(taggedRoot, "Plain.mp4"), await readFile(untagged));
   const tagged = new CollectionService();
   await tagged.open(taggedRoot);
   const taggedClip = tagged.clips.find((entry) => entry.name === "Untitled");
   assert.equal(taggedClip?.source, "Demo game", "a clip's own tag restores its source");
   assert.equal(taggedClip?.applicationId, tag.application.id, "a clip's own tag restores its application");
   assert.equal(taggedClip?.createdAt, tag.savedAt, "a clip's own tag restores when it was saved");
   assert.equal(tagged.clips.find((entry) => entry.name === "Plain")?.applicationId, undefined, "an untagged clip stays unassigned");

   const mergeRoot = join(workspace, "merge-collection");
   const mergeTrash = join(workspace, "merge-trash");
   await mkdir(mergeRoot);
   await mkdir(mergeTrash);
   const encodeSession = async (output: string, frequency: number, size = "320x180") =>
      runMedia("ffmpeg", [
         ...ffmpegBase,
         "-y",
         "-f",
         "lavfi",
         "-i",
         `testsrc2=size=${size}:rate=30`,
         "-f",
         "lavfi",
         "-i",
         `sine=frequency=${frequency}:sample_rate=48000`,
         "-f",
         "lavfi",
         "-i",
         `sine=frequency=${frequency * 1.5}:sample_rate=48000`,
         "-t",
         "14",
         "-map",
         "0",
         "-map",
         "1",
         "-map",
         "2",
         "-c:v",
         "libx264",
         "-preset",
         "ultrafast",
         "-bf",
         "0",
         "-g",
         "30",
         "-keyint_min",
         "30",
         "-sc_threshold",
         "0",
         "-c:a",
         "aac",
         "-metadata:s:a:0",
         "title=Master",
         "-metadata:s:a:1",
         "title=Microphone",
         output,
      ]);
   // The recorder starts each clip at a keyframe of the same encoder output: a stream copy from it.
   const saveFromSession = (source: string, from: number, length: number, output: string, extra: string[] = []) =>
      runMedia("ffmpeg", [
         ...ffmpegBase,
         "-y",
         "-ss",
         String(from),
         "-i",
         source,
         "-t",
         String(length),
         "-map",
         "0",
         "-c",
         "copy",
         // The recorder names every track. MP4 stores it where a plain stream copy drops it.
         "-metadata:s:a:0",
         "title=Master",
         "-metadata:s:a:1",
         "title=Microphone",
         ...extra,
         output,
      ]);
   const sessionVideo = join(workspace, "merge-session.mp4");
   const otherSession = join(workspace, "merge-other-session.mp4");
   await encodeSession(sessionVideo, 440);
   await encodeSession(otherSession, 550);
   const smallSession = join(workspace, "merge-small-session.mp4");
   await encodeSession(smallSession, 440, "160x120");
   const pairs = {
      merged: [join(mergeRoot, "Game older.mp4"), join(mergeRoot, "Game newer.mp4")],
      viewed: [join(mergeRoot, "Viewed older.mp4"), join(mergeRoot, "Viewed newer.mp4")],
      unrelated: [join(mergeRoot, "Unrelated older.mp4"), join(mergeRoot, "Unrelated newer.mp4")],
      stuck: [join(mergeRoot, "Stuck older.mp4"), join(mergeRoot, "Stuck newer.mp4")],
   } as const;
   for (const [name, [older, newer]] of Object.entries(pairs)) {
      await saveFromSession(sessionVideo, 0, 6, older);
      await saveFromSession(name === "unrelated" ? otherSession : sessionVideo, 3, 7, newer);
   }
   const resizedPairs = Object.fromEntries(
      ["joined", "stopped"].map((name) => [name, [join(mergeRoot, `${name} (160x120).mp4`), join(mergeRoot, `${name}.mp4`)]])
   ) as Record<"joined" | "stopped", [string, string]>;
   for (const [older, newer] of Object.values(resizedPairs)) {
      await saveFromSession(smallSession, 0, 4, older);
      await saveFromSession(sessionVideo, 5, 6, newer, ["-metadata", "acroclip=kept", "-movflags", "use_metadata_tags"]);
   }
   const leftover = join(mergeRoot, ".acroclip-merge-00000000-0000-4000-8000-000000000000.mp4");
   await writeFile(leftover, "interrupted merge");
   const merging = new CollectionService();
   await merging.open(mergeRoot);
   await assert.rejects(stat(leftover), { code: "ENOENT" }, "an interrupted merge's copy is cleaned up");
   const idFor = (path: string) => {
      const found = merging.clips.find((entry) => entry.path === path);
      assert.ok(found, `${path} is in the collection`);
      return found.id;
   };
   assert.ok(
      merging.clips.every((entry) => entry.watched),
      "videos already in a collection before view tracking count as watched"
   );
   const trashInto = async (path: string) => rename(path, join(mergeTrash, `${Date.now()}-${path.split(/[\\/]/).at(-1)}`));
   const [olderPath, newerPath] = pairs.merged;
   const olderId = idFor(olderPath),
      newerId = idFor(newerPath);
   const olderBytes = await readFile(olderPath);
   const mergedOutcome = await merging.mergeRecordings(olderId, newerId, trashInto);
   assert.ok(mergedOutcome.merged, `overlapping clips merge: ${mergedOutcome.merged ? "" : mergedOutcome.reason}`);
   assert.equal(mergedOutcome.previousKept, false);
   assert.ok(Math.abs(mergedOutcome.duration - 10) < 0.1, `merged clip covers both saves, got ${mergedOutcome.duration}`);
   await assert.rejects(stat(olderPath), { code: "ENOENT" }, "the older clip went to the trash");
   const trashed = await readdir(mergeTrash);
   assert.equal(trashed.length, 1);
   assert.deepEqual(await readFile(join(mergeTrash, trashed[0]!)), olderBytes, "the trash holds the older clip unchanged");
   const mergedInfo = await probe(newerPath);
   assert.deepEqual(
      mergedInfo.tracks.map((track) => track.title),
      ["Master", "Microphone"],
      "the merged clip keeps its audio track names"
   );
   await runMedia("ffmpeg", ["-v", "error", "-i", newerPath, "-f", "null", "-"]);
   const mergedClip = merging.clips.find((entry) => entry.id === newerId);
   assert.equal(mergedClip?.path, newerPath, "the merged clip keeps the newer clip's name and identity");
   assert.equal(mergedClip?.mergedFrom, 2);
   assert.ok(!merging.clips.some((entry) => entry.id === olderId), "the older clip leaves the library");

   const [viewedOlder, viewedNewer] = pairs.viewed;
   await merging.markViewed(idFor(viewedOlder));
   const viewedOutcome = await merging.mergeRecordings(idFor(viewedOlder), idFor(viewedNewer), trashInto);
   assert.equal(viewedOutcome.merged, false, "a clip someone opened is never merged away");
   assert.ok((await stat(viewedOlder)).size > 0 && (await stat(viewedNewer)).size > 0);

   const [unrelatedOlder, unrelatedNewer] = pairs.unrelated;
   const unrelatedBefore = await fileIdentity(unrelatedNewer);
   const unrelatedOutcome = await merging.mergeRecordings(idFor(unrelatedOlder), idFor(unrelatedNewer), trashInto);
   assert.equal(unrelatedOutcome.merged, false, "clips from different sessions keep both");
   assert.equal(await fileIdentity(unrelatedNewer), unrelatedBefore, "a refused merge leaves the newer clip untouched");
   assert.ok((await stat(unrelatedOlder)).size > 0);

   const [stuckOlder, stuckNewer] = pairs.stuck;
   const stuckOutcome = await merging.mergeRecordings(idFor(stuckOlder), idFor(stuckNewer), () => Promise.reject(new Error("No trash on this drive")));
   assert.ok(stuckOutcome.merged && stuckOutcome.previousKept, "an older clip that can't go to the trash stays, never deleted");
   assert.ok((await stat(stuckOlder)).size > 0);
   assert.ok(merging.clips.some((entry) => entry.path === stuckOlder));
   assert.equal((await readdir(mergeRoot)).filter((name) => name.startsWith(".acroclip-merge-")).length, 0, "no merge copies remain");

   const [partOlder, partNewer] = resizedPairs.joined;
   const partId = idFor(partNewer);
   const lastFrame = (path: string) =>
      runMedia("ffmpeg", ["-v", "error", "-sseof", "-0.5", "-i", path, "-map", "0:v:0", "-c:v", "png", "-pix_fmt", "rgb48be", "-f", "framemd5", "-"]).then(
         (text) => text.trim().split("\n").at(-1)!.split(",").at(-1)
      );
   const newestFrame = await lastFrame(partNewer);
   const joinedOutcome = await merging.mergeRecordings(idFor(partOlder), partId, trashInto);
   assert.ok(joinedOutcome.merged, `parts with two picture sizes join: ${joinedOutcome.merged ? "" : joinedOutcome.reason}`);
   const joinedInfo = await probe(partNewer);
   assert.deepEqual([joinedInfo.width, joinedInfo.height], [320, 180], "the joined clip has the newer part's size");
   assert.ok(Math.abs(joinedInfo.duration - 10) < 0.1, `the joined clip covers both parts, got ${joinedInfo.duration}`);
   assert.deepEqual(
      joinedInfo.tracks.map((track) => track.title),
      ["Master", "Microphone"]
   );
   const ownTag = await runMedia("ffprobe", ["-v", "error", "-show_entries", "format_tags=acroclip", "-of", "default=nk=1:nw=1", partNewer]);
   assert.equal(ownTag.trim(), "kept", "the joined clip keeps its own tag");
   assert.equal(await lastFrame(partNewer), newestFrame, "the newer part's picture isn't encoded again");
   await assert.rejects(stat(partOlder), { code: "ENOENT" }, "the older part went to the trash");
   assert.equal(merging.clips.find((entry) => entry.id === partId)?.mergedFrom, undefined, "one save that was split doesn't count as extended");
   const [stoppedOlder, stoppedNewer] = resizedPairs.stopped;
   const stoppedBefore = [await fileIdentity(stoppedOlder), await fileIdentity(stoppedNewer)];
   const stoppedOutcome = await merging.mergeRecordings(idFor(stoppedOlder), idFor(stoppedNewer), trashInto, AbortSignal.abort());
   assert.equal(stoppedOutcome.merged, false, "a stopped join keeps both parts");
   assert.deepEqual([await fileIdentity(stoppedOlder), await fileIdentity(stoppedNewer)], stoppedBefore);
   assert.equal((await readdir(join(mergeRoot, ".acroclip"))).filter((name) => name.startsWith("merge-")).length, 0, "no join leftovers remain");

   const mergeReopened = new CollectionService();
   await mergeReopened.open(mergeRoot);
   assert.equal(mergeReopened.clips.find((entry) => entry.id === newerId)?.mergedFrom, 2, "merge details survive reopening");

   const trimRoot = join(workspace, "trim-collection");
   await mkdir(trimRoot);
   const recorderClip = join(trimRoot, "Game moment.mp4");
   await saveFromSession(sessionVideo, 0, 10, recorderClip);
   const importedClip = join(trimRoot, "Imported.mp4");
   await runMedia("ffmpeg", [
      ...ffmpegBase,
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000",
      "-t",
      "10",
      "-map",
      "0",
      "-map",
      "1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-bf",
      "2",
      "-g",
      "90",
      "-sc_threshold",
      "0",
      "-c:a",
      "aac",
      "-metadata:s:a:0",
      "title=Game",
      importedClip,
   ]);
   const trimLeftover = join(trimRoot, ".acroclip-trim-00000000-0000-4000-8000-000000000000.mp4");
   await writeFile(trimLeftover, "interrupted trim");
   const trimWarnings: string[] = [];
   const trimming = new CollectionService({ onWarning: (text) => trimWarnings.push(text) });
   await trimming.open(trimRoot);
   await assert.rejects(stat(trimLeftover), { code: "ENOENT" }, "an interrupted trim's copy is cleaned up");
   const trimmedId = (path: string) => {
      const found = trimming.clips.find((entry) => entry.path === path);
      assert.ok(found, `${path} is in the collection`);
      return found.id;
   };
   const frameHash = async (path: string, time: number) => {
      const output = await runMedia("ffmpeg", [
         "-v",
         "error",
         "-ss",
         String(time),
         "-i",
         path,
         "-frames:v",
         "1",
         "-map",
         "0:v:0",
         "-c:v",
         "png",
         "-pix_fmt",
         "rgb48be",
         "-f",
         "framemd5",
         "-",
      ]);
      return output.trim().split("\n").at(-1)?.split(",").at(-1)?.trim();
   };
   await trimming.createCategory("Highlights");
   const highlight = trimming.categories.find((category) => category.name === "Highlights")!.id;
   const momentId = trimmedId(recorderClip);
   await trimming.tagClips([momentId], highlight, true);
   const momentBefore = await fileIdentity(recorderClip);
   const copyId = (await trimming.trimClip(momentId, 2.5, 7.25, "copy"))?.clipId;
   assert.ok(copyId && copyId !== momentId, `a trim saves a new clip: ${trimming.jobs.at(-1)?.message}`);
   const copy = trimming.clips.find((entry) => entry.id === copyId);
   assert.equal(copy?.path, join(trimRoot, "Game moment (Trim).mp4"), "the copy sits beside the original");
   assert.deepEqual(copy.categories, [highlight], "the copy keeps the original's tags");
   assert.equal(await fileIdentity(recorderClip), momentBefore, "saving a copy leaves the original untouched");
   const copyInfo = await probe(copy.path);
   assert.ok(Math.abs(copyInfo.duration - 4.75) < 0.05, `the copy keeps the chosen 4.75 s, got ${copyInfo.duration}`);
   assert.deepEqual(
      copyInfo.tracks.map((track) => track.title),
      ["Master", "Microphone"],
      "the copy keeps every audio track and its name"
   );
   await runMedia("ffmpeg", ["-v", "error", "-xerror", "-i", copy.path, "-map", "0", "-f", "null", "-"]);
   assert.equal(await frameHash(copy.path, 1.5), await frameHash(recorderClip, 4), "frames between keyframes are copied unchanged");
   const secondCopy = (await trimming.trimClip(momentId, 0, 5, "copy"))?.clipId;
   assert.equal(trimming.clips.find((entry) => entry.id === secondCopy)?.path, join(trimRoot, "Game moment (Trim 2).mp4"), "a second copy gets its own name");

   const importedId = trimmedId(importedClip);
   const importedBytes = await readFile(importedClip);
   const untrimmedFolder = join(trimRoot, ".acroclip", "untrimmed");
   await trimming.createShareable(importedId, 2);
   const shareableBefore = trimming.clips.find((entry) => entry.id === importedId)?.shareables[0];
   assert.ok(shareableBefore, `the clip has a shareable to keep in sync: ${trimming.jobs.at(-1)?.message}`);
   const replaced = await trimming.trimClip(importedId, 1.3, 8.6, "replace");
   assert.equal(replaced?.clipId, importedId, `replacing keeps the clip: ${trimming.jobs.at(-1)?.message}`);
   const replacedInfo = await probe(importedClip);
   assert.ok(Math.abs(replacedInfo.duration - 7.3) < 0.05, `the replaced clip keeps the chosen 7.3 s, got ${replacedInfo.duration}`);
   assert.deepEqual(
      replacedInfo.tracks.map((track) => track.title),
      ["Game"]
   );
   await runMedia("ffmpeg", ["-v", "error", "-xerror", "-i", importedClip, "-map", "0", "-f", "null", "-"]);
   const kept = await readdir(untrimmedFolder);
   assert.equal(kept.length, 1, "a trim keeps one untrimmed recording");
   assert.deepEqual(await readFile(join(untrimmedFolder, kept[0]!)), importedBytes, "the untrimmed recording is the original, byte for byte");
   const afterTrim = trimming.clips.find((entry) => entry.id === importedId);
   assert.equal(afterTrim?.path, importedClip, "the trim takes the original's place");
   assert.ok(afterTrim.untrimmed && Math.abs(afterTrim.untrimmed.start - 1.3) < 0.05 && Math.abs(afterTrim.untrimmed.end - 8.6) < 0.05);
   assert.ok(Math.abs(afterTrim.untrimmed.duration - 10) < 0.05, "the viewer learns the untrimmed recording's length");
   await trimming.runner.settled();
   const syncedShare = trimming.clips.find((entry) => entry.id === importedId)?.shareables[0];
   assert.equal(syncedShare?.id, shareableBefore.id, `the shareable follows the trim: ${trimming.jobs.at(-1)?.message}`);
   const syncedInfo = await probe(syncedShare.path);
   assert.ok(Math.abs(syncedInfo.duration - 7.3) < 0.1, `the shareable is cut to the trim, got ${syncedInfo.duration}`);
   assert.ok(syncedShare.size <= 2_000_000, "the cut shareable stays under its size limit");
   assert.deepEqual(
      trimWarnings.filter((text) => text.includes("instead of cutting")),
      [],
      "a narrower trim cuts the shareable instead of encoding it again"
   );

   const widened = await trimming.trimClip(importedId, 0.5, 9.5, "replace");
   assert.equal(widened?.restored, false, `widening a trim works from the untrimmed recording: ${trimming.jobs.at(-1)?.message}`);
   assert.ok(Math.abs((await probe(importedClip)).duration - 9) < 0.05, "the wider trim gets footage the first trim cut off");
   assert.deepEqual(await readdir(untrimmedFolder), kept, "trimming again reuses the same untrimmed recording");
   await trimming.runner.settled();
   const reencoded = trimming.clips.find((entry) => entry.id === importedId)?.shareables[0];
   assert.ok(
      reencoded && Math.abs((await probe(reencoded.path)).duration - 9) < 0.1,
      `a wider trim encodes the shareable again: ${trimming.jobs.at(-1)?.message}`
   );

   await trimming.createShareable(importedId, 2, false, { start: 2, end: 5 });
   const partial = trimming.clips.find((entry) => entry.id === importedId)?.shareables.at(-1);
   assert.deepEqual(partial?.part, { start: 2, end: 5 }, `a part of the untrimmed recording becomes a shareable: ${trimming.jobs.at(-1)?.message}`);
   assert.ok(Math.abs((await probe(partial.path)).duration - 3) < 0.1, "only the chosen part goes in");
   const partialIdentity = await fileIdentity(partial.path);
   await trimming.setCover(importedId, 3);
   await trimming.trimClip(importedId, 5, 9, "replace");
   assert.equal(
      trimming.clips.find((entry) => entry.id === importedId)?.cover,
      undefined,
      "a trim that crops the picked thumbnail off goes back to the automatic one"
   );

   const restored = await trimming.trimClip(importedId, 0, 10, "replace");
   assert.equal(restored?.restored, true, `dragging the handles back out restores the clip: ${trimming.jobs.at(-1)?.message}`);
   assert.deepEqual(await readFile(importedClip), importedBytes, "a restore brings back the original bytes");
   assert.deepEqual(await readdir(untrimmedFolder), [], "a restore lets go of the untrimmed recording");
   assert.equal(trimming.clips.find((entry) => entry.id === importedId)?.untrimmed, undefined);
   await trimming.runner.settled();
   assert.equal(await fileIdentity(partial.path), partialIdentity, "a shared part stays as it was picked");
   const cover = trimming.clips.find((entry) => entry.id === importedId)?.cover;
   assert.ok(cover !== undefined && Math.abs(cover - 3.5) < 0.05, `the picked thumbnail comes back once the trim is undone, got ${cover}`);

   // A trim waits for its own clip's shareable instead of refusing, and never waits behind another clip's.
   const sharesBefore = new Set(trimming.clips.find((entry) => entry.id === importedId)?.shareables.map((share) => share.id));
   const encoding = trimming.createShareable(importedId, 2);
   const queuedTrim = trimming.trimClip(importedId, 1, 9, "replace");
   const otherTrim = await trimming.trimClip(secondCopy!, 0.5, 4, "replace");
   assert.equal(otherTrim?.clipId, secondCopy, `another clip trims while a shareable encodes: ${trimming.jobs.at(-1)?.message}`);
   const encodeJob = trimming.jobs.findLast((job) => job.clipId === importedId && job.kind === "shareable" && !job.update);
   assert.ok(encodeJob && ["queued", "running"].includes(encodeJob.state), "the other clip's trim did not wait for the shareable");
   await encoding;
   assert.equal((await queuedTrim)?.clipId, importedId, `a trim queued behind the clip's shareable still runs: ${trimming.jobs.at(-1)?.message}`);
   await trimming.runner.settled();
   const followed = trimming.clips.find((entry) => entry.id === importedId)?.shareables ?? [];
   const made = followed.find((share) => !sharesBefore.has(share.id));
   assert.ok(made && followed.length === sharesBefore.size + 1, `the new shareable is kept: ${trimming.jobs.at(-1)?.message}`);
   assert.ok(Math.abs((await probe(made.path)).duration - 8) < 0.1, "the shareable made before the queued trim follows it");
   await trimming.trimClip(importedId, 0, 10, "replace");
   await trimming.trimClip(secondCopy!, 0, 5, "replace");
   await trimming.runner.settled();
   await trimming.deleteFiles([{ id: importedId, shareableId: made.id }], (path) => rm(path));

   const twice = await trimming.trimClip(importedId, 2, 4, "replace");
   await trimming.runner.settled();
   const keptCover = trimming.clips.find((entry) => entry.id === importedId)?.cover;
   assert.ok(keptCover !== undefined && Math.abs(keptCover - 1.5) < 0.05, `the picked thumbnail keeps its frame through a trim, got ${keptCover}`);
   const moment = await trimming.trimClip(importedId, 6, 8, "copy");
   assert.ok(twice && moment && moment.clipId !== importedId, `a second moment saves as a copy from the untrimmed recording: ${trimming.jobs.at(-1)?.message}`);
   const second = trimming.clips.find((entry) => entry.id === moment.clipId)!;
   assert.ok(Math.abs((await probe(second.path)).duration - 2) < 0.05, "the copy holds the second moment, which the first trim had cut off");
   assert.equal(second.untrimmed?.path, trimming.clips.find((entry) => entry.id === importedId)?.untrimmed?.path, "both clips share one untrimmed recording");
   await trimming.runner.settled();
   const shared = await readdir(untrimmedFolder);
   assert.equal(shared.length, 1);
   await trimming.trimClip(moment.clipId, 0, 10, "replace");
   assert.deepEqual(await readdir(untrimmedFolder), shared, "restoring one clip keeps the recording the other still uses");
   assert.deepEqual(await readFile(second.path), importedBytes);
   await trimming.runner.settled();

   // A crash between moving the original and placing the trim is undone on the next open.
   const crashClip = join(trimRoot, "Crash.mp4");
   await copyFile(importedClip, crashClip);
   await trimming.refresh();
   const crashId = trimmedId(crashClip);
   const crashBytes = await readFile(crashClip);
   const metadataPath = join(trimRoot, ".acroclip", "collection.json");
   const interrupted = async (staged: boolean) => {
      const stagedPath = join(trimRoot, ".acroclip-trim-11111111-1111-4111-8111-111111111111.mp4");
      const keptName = `Crash (${Date.now()}).mp4`;
      await copyFile(importedClip, stagedPath);
      const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as { swaps?: unknown[] };
      metadata.swaps = [
         {
            clipId: crashId,
            clip: "Crash.mp4",
            staged: ".acroclip-trim-11111111-1111-4111-8111-111111111111.mp4",
            createdUntrimmed: keptName,
            after: { file: keptName, identity: await fileIdentity(crashClip), duration: 10, start: 2, end: 4, trimmedAt: Date.now() },
            staleShareables: [],
         },
      ];
      await writeFile(metadataPath, JSON.stringify(metadata));
      await rename(crashClip, join(untrimmedFolder, keptName));
      if (!staged) await rename(stagedPath, crashClip);
      const reopened = new CollectionService();
      await reopened.open(trimRoot);
      return reopened.clips.find((entry) => entry.id === crashId);
   };
   const undone = await interrupted(true);
   assert.deepEqual(await readFile(crashClip), crashBytes, "an interrupted trim puts the original back");
   assert.equal(undone?.untrimmed, undefined);
   assert.equal((await readdir(trimRoot)).filter((name) => name.startsWith(".acroclip-trim-")).length, 0, "the staged trim is removed");
   const finished = await interrupted(false);
   assert.equal(finished?.path, crashClip, "a trim that was already in place is finished, keeping the clip's identity and tags");
   assert.ok(finished.untrimmed, "the finished trim keeps its untrimmed recording");
   assert.deepEqual(await readFile(finished.untrimmed.path), crashBytes);

   const cleaning = new CollectionService();
   await cleaning.open(trimRoot);
   const stillKept = (await readdir(untrimmedFolder)).length;
   assert.ok(stillKept > 0);
   await cleaning.cleanUp(30);
   assert.equal((await readdir(untrimmedFolder)).length, stillKept, "recent untrimmed recordings stay");
   await cleaning.cleanUp(30, Date.now() + 31 * 86_400_000);
   assert.deepEqual(await readdir(untrimmedFolder), [], "untrimmed recordings older than the cleanup age are removed");
   assert.ok(
      cleaning.clips.every((entry) => !entry.untrimmed && !entry.shareables.length),
      "old shareables are removed too"
   );
   assert.ok(existsSync(crashClip) && existsSync(importedClip), "cleanup never touches clips");
   await trimming.open(trimRoot);

   const cancelled = trimming.trimClip(momentId, 1, 9, "copy");
   while (!trimming.pendingJobs.some((job) => job.kind === "trim")) await delay(5);
   trimming.runner.cancel(trimming.pendingJobs.find((job) => job.kind === "trim")!.id);
   assert.equal(await cancelled, null, "a cancelled trim saves nothing");
   assert.equal(trimming.jobs.at(-1)?.state, "cancelled");
   assert.equal((await readdir(trimRoot)).filter((name) => name.startsWith(".acroclip-trim-")).length, 0, "no trim copies remain");
   assert.equal((await readdir(join(trimRoot, ".acroclip"))).filter((name) => name.startsWith("trim-")).length, 0, "no trim work remains");
   assert.equal(trimming.clips.filter((entry) => entry.path.includes("(Trim")).length, 3);
   console.log(
      "Media verification passed: in-process header reads matching ffprobe, thumbnails that skip flat endings and cache migration, keyframe hover strips, loudness envelopes, real multi-track video, full-duration size-target export, playback decode, categories, cancellation, folder conflicts, relative moves, metadata recovery, deletion boundaries, lossless merging of overlapping saves, and trimming as a copy or in place with untrimmed recordings, shareable sync, crash recovery and cleanup."
   );
} finally {
   assert.ok(withinRoot(await realpath(tmpdir()), workspace), "test cleanup stays within isolated temporary workspace");
   await rm(workspace, { recursive: true, force: true });
}
