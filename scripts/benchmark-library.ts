import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CollectionService } from "../src/main/collection";
import { CollectionRefresh } from "../src/main/collection-refresh";
import { fileIdentity } from "../src/main/file-ops";
import { ffmpegBase, runMedia } from "../src/main/media";
import { StateChanges } from "../src/main/state-changes";
import { defaultPreferences, stoppedRecorder } from "../src/shared/defaults";
import type { AppState } from "../src/shared/types";
import { measure, report } from "./benchmark-support";

// Times what a large library costs. Bundle it for Node, the engine the app runs on, and give it an earlier result to compare with:
//    bun build scripts/benchmark-library.ts --target node --outfile .cache/benchmark-library.mjs
//    node .cache/benchmark-library.mjs .cache/library-after.json .cache/library-before.json
const total = Number(process.env["CLIPS"] ?? 5000);
const root = await mkdtemp(join(tmpdir(), "acroclip-library-benchmark-"));
let changed: (() => void) | undefined;
const service = () => new CollectionService({ scanConcurrency: () => 4, onChange: () => changed?.(), mediaUrl: (path) => `media://${path}` });
/** Milliseconds until `shown` holds, and until `action` settles. */
async function latency(action: () => Promise<unknown>, shown: () => boolean) {
   const start = performance.now();
   let visible: number | undefined;
   changed = () => {
      if (visible === undefined && shown()) visible = performance.now() - start;
   };
   await action();
   const settled = performance.now() - start;
   changed();
   changed = undefined;
   assert.ok(visible !== undefined);
   return { visible, settled };
}
async function measureLatency(name: string, count: number, step: (index: number) => Promise<{ visible: number; settled: number }>) {
   const runs: Array<{ visible: number; settled: number }> = [];
   for (let index = 0; index < count; index++) runs.push(await step(index));
   for (const part of ["visible", "settled"] as const) await measure(`${name}, ${part}`, runs.length, (index) => runs[index]![part]);
}

try {
   const video = join(root, "source.mp4");
   await runMedia("ffmpeg", [...ffmpegBase, "-y", "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=10", "-t", "1", "-c:v", "libx264", video]);
   const media = await readFile(video);
   /** The same video with a different tail, so every clip has its own identity. */
   const distinct = () => {
      const box = Buffer.alloc(44);
      box.writeUInt32BE(44, 0);
      box.write(`free${randomUUID()}`, 4, "latin1");
      return Buffer.concat([media, box]);
   };
   const library = join(root, "library");
   const thumbnails = join(library, ".acroclip", "thumbnails");
   const folders = Array.from({ length: 40 }, (_, index) => `Game ${index}`);
   for (const folder of folders) await mkdir(join(library, folder), { recursive: true });
   await mkdir(thumbnails, { recursive: true });
   const addVideo = async (path: string) => {
      await writeFile(path, distinct());
      const identity = await fileIdentity(path);
      await writeFile(join(thumbnails, `${identity}.content-frame-v2.jpg`), "thumbnail");
      return path;
   };
   const paths = Array.from({ length: total }, (_, index) => join(library, folders[index % folders.length]!, `Moment ${index}.mp4`));
   for (let start = 0; start < total; start += 50) await Promise.all(paths.slice(start, start + 50).map(addVideo));

   await measure("first import of the whole library", 1, async () => service().open(library));

   // Three years of use: tags, sources and shareables on top of what the import found.
   const metadataPath = join(library, ".acroclip", "collection.json");
   type Stored = { id: string; relativePath: string; source: string; createdAt: number; categories: string[]; shareables: unknown[] };
   const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as { collectionId: string; categories: unknown[]; clips: Stored[] };
   const now = new Date(2026, 11, 1, 20).getTime();
   metadata.categories = Array.from({ length: 12 }, (_, index) => ({ id: `tag-${index}`, name: `Tag ${index}`, color: "#ff8800", icon: "tag" }));
   await mkdir(join(library, "shareables"));
   await writeFile(join(library, "shareables", ".acroclip-owner.json"), JSON.stringify({ collectionId: metadata.collectionId }));
   for (const [index, clip] of metadata.clips.entries()) {
      clip.source = `Game ${index % 40}`;
      clip.createdAt = now - Math.floor((index / total) * 1000) * 86_400_000 - index * 60_000;
      if (index % 3 === 0) clip.categories = [`tag-${index % 12}`, `tag-${(index + 5) % 12}`];
      if (index % 5) continue;
      const share = join(library, "shareables", `share-${index}.mp4`);
      await writeFile(share, distinct());
      clip.shareables = [
         {
            id: `share-${index}`,
            relativePath: relative(library, share),
            absolutePath: share,
            identity: await fileIdentity(share),
            size: media.length + 44,
            targetMB: 10,
            createdAt: clip.createdAt,
         },
      ];
   }
   await writeFile(metadataPath, JSON.stringify(metadata));
   await service().open(library);

   const opens: Array<{ visible: number; settled: number }> = [];
   let collection = service();
   for (let index = 0; index < 5; index++) {
      collection = service();
      opens.push(
         await latency(
            () => collection.open(library),
            () => collection.clips.length === total
         )
      );
   }
   await measureLatency("start with the library", opens.length, (index) => Promise.resolve(opens[index]!));
   assert.equal(collection.clips.filter((clip) => clip.shareables.length).length, Math.ceil(total / 5));

   await measure("check every file for changes", 7, () => collection.refresh());
   await measure("full scan without changes", 5, () => collection.scan());
   await measure("start following changes, blocking", 7, () => {
      const follower = new CollectionRefresh({ refresh: () => Promise.resolve(), busy: () => false, log: (message) => assert.fail(message) });
      const start = performance.now();
      follower.update(library, true);
      const blocked = performance.now() - start;
      follower.close();
      return blocked;
   });

   const external = (index: number) => join(library, folders[0]!, `External ${index}.mp4`);
   await measureLatency("video added by another app", 5, async (index) => {
      const path = await addVideo(external(index));
      return latency(
         () => collection.refresh([path]),
         () => collection.clips.some((clip) => clip.path === path)
      );
   });
   await measureLatency("clip saved by the recorder", 7, async (index) => {
      const path = await addVideo(join(library, folders[1]!, `Saved ${index}.mp4`));
      return latency(
         () => collection.registerRecording(path, "Game 1"),
         () => collection.clips.some((clip) => clip.path === path)
      );
   });

   const tagged = (id: string, tag: string) => collection.clips.find((clip) => clip.id === id)!.categories.includes(tag);
   const pick = (start: number, count: number) => collection.clips.slice(start, start + count).map((clip) => clip.id);
   await measureLatency("tag one clip", 9, () => {
      const id = collection.clips[1000]!.id;
      const before = tagged(id, "tag-3");
      return latency(
         () => collection.tagClips([id], "tag-3", !before),
         () => tagged(id, "tag-3") !== before
      );
   });
   await measure("tag 25 clips", 1, () => collection.tagClips(pick(200, 25), "tag-7", true));
   await measureLatency("rename a clip", 3, (index) => {
      const id = collection.clips[1500 + index]!.id;
      return latency(
         () => collection.edits.renameClip(id, `Renamed ${index}`),
         () => collection.clips.some((clip) => clip.name === `Renamed ${index}`)
      );
   });
   await measure("move 25 clips to a folder", 1, async () => {
      assert.equal((await collection.edits.moveClips(pick(300, 25), folders[2]!)) > 20, true);
   });
   const trash = (path: string) => rm(path);
   await measure("delete 25 clips", 1, async () => {
      const ids = pick(500, 25);
      const before = collection.clips.length;
      await collection.deleteFiles(
         ids.map((id) => ({ id })),
         trash
      );
      assert.equal(collection.clips.length, before - 25);
   });
   const files = collection.clips.slice(700, 800).map((clip) => clip.path);
   await measure("find who owns 100 copied files", 3, () => {
      for (const path of files) assert.ok(collection.owner(path));
   });
   await measure("remember 100 copied files as shared", 1, () => collection.markShared(files));

   const state: AppState = {
      windowVisible: true,
      background: false,
      preferences: defaultPreferences,
      clips: collection.clips,
      collectionStatus: { root: library, phase: "ready" },
      folders: collection.folders,
      applicationIcons: {},
      categories: collection.categories,
      jobs: [],
      recorder: { ...stoppedRecorder },
      pendingPreferences: {},
      savingClips: [],
      update: { state: "idle", version: "", progress: 0, message: "" },
      version: "benchmark",
      platform: process.platform,
   };
   const changes = new StateChanges();
   changes.event(state);
   await measure("tell the window after a rescan", 5, async () => {
      await collection.scan();
      state.clips = collection.clips;
      const start = performance.now();
      changes.event(state);
      return performance.now() - start;
   });
   await measure("tell the window about one changed clip", 5, async (index) => {
      await collection.tagClips([collection.clips[50 + index]!.id], "tag-2", !collection.clips[50 + index]!.categories.includes("tag-2"));
      state.clips = collection.clips;
      const start = performance.now();
      assert.ok(changes.event(state));
      return performance.now() - start;
   });
   await collection.previews.thumbnailsSettled();

   await report();
} finally {
   await rm(root, { recursive: true, force: true });
}
