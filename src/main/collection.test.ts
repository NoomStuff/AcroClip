import { describe, expect, it, vi } from "vitest";
import { basename, dirname, resolve, join } from "node:path";
import type { ClipTag } from "../shared/clip-tag";
import { chmod, mkdir, symlink, mkdtemp, rm, writeFile, readFile, stat, realpath, rename, utimes } from "node:fs/promises";
import os from "node:os";
import { CollectionService } from "./collection";
import { withinRoot } from "./file-ops";
import { libraryMessages } from "./library-messages";
import { previewFilename } from "../shared/filename";
import { defaultPreferences } from "../shared/defaults";
import type * as fileOperations from "node:fs/promises";
import type * as mediaOperations from "./media";

const io = vi.hoisted(() => ({
   identities: 0,
   writes: 0,
   exported: [] as string[],
   beforeProbe: undefined as (() => Promise<void>) | undefined,
   afterLink: undefined as (() => Promise<void>) | undefined,
   /** Fails the next exclusive file creation, like a full disk. */
   writeFailure: undefined as Error | undefined,
   /** The AcroClip tag each file name carries. */
   tags: new Map<string, ClipTag>(),
   /** Seconds each file name lasts, when it isn't 10. */
   durations: new Map<string, number>(),
}));
vi.mock("node:fs/promises", async (original) => {
   const fs = await original<typeof fileOperations>();
   return {
      ...fs,
      open: async (...args: Parameters<typeof fs.open>) => {
         if (args[1] === "r") io.identities++;
         if (args[1] === "wx") {
            io.writes++;
            const failure = io.writeFailure;
            io.writeFailure = undefined;
            if (failure) throw failure;
         }
         return fs.open(...args);
      },
      link: async (...args: Parameters<typeof fs.link>) => {
         await fs.link(...args);
         await io.afterLink?.();
      },
   };
});
vi.mock("./media", async (original) => {
   const media = await original<typeof mediaOperations>();
   return {
      ...media,
      probe: async (path: string) => {
         await io.beforeProbe?.();
         if (basename(path).startsWith("Broken")) throw new media.UnreadableMedia("moov atom not found");
         const tag = io.tags.get(basename(path));
         return {
            duration: io.durations.get(basename(path)) ?? 10,
            width: 640,
            height: 360,
            frameRate: 30,
            videoCodec: "h264",
            tracks: [],
            ...(tag ? { tag } : {}),
         };
      },
      runMedia: async (_name: string, args: string[]) => {
         await writeFile(args.at(-1)!, "fixture thumbnail");
         return "";
      },
      createThumbnail: async (_source: string, output: string) => {
         await writeFile(output, "fixture thumbnail");
      },
      encodeShareable: async (source: string, output: string) => {
         io.exported.push(source);
         await writeFile(output, `shareable of ${source}`);
      },
   };
});

// Match the canonical paths returned by the collection, including Windows short temp paths.
async function temporaryDirectory(prefix: string): Promise<string> {
   return realpath(await mkdtemp(join(os.tmpdir(), prefix)));
}

describe("collection folder operations", () => {
   it("clears what an interrupted trim or shareable left behind, and nothing else", async () => {
      const root = await temporaryDirectory("acroclip-leftovers-");
      const id = "00000000-0000-4000-8000-000000000000";
      const left = [
         `.acroclip/trim-${id}/part.ts`,
         `.acroclip/sync-${id}/part.ts`,
         `.acroclip/shareable-${id}-0/pass-0.log`,
         `.acroclip/pass-${id}-0.log.temp`,
      ];
      const beside = [`shareables/.acroclip-${id}.mp4`, `shareables/game/.acroclip-${id}-1.mp4`, `.acroclip-trim-${id}.mp4`];
      const kept = [".acroclip/untrimmed/clip (1700000000000).mp4", ".acroclip/pass-notes.txt", `.acroclip-old-${id}.mp4`, "clip.mp4"];
      for (const name of [...left, ...beside, ...kept]) {
         await mkdir(dirname(join(root, name)), { recursive: true });
         await writeFile(join(root, name), name);
      }
      const collection = new CollectionService();
      await collection.open(root);
      const exists = (name: string) =>
         stat(join(root, name)).then(
            () => true,
            () => false
         );
      expect(await Promise.all([...left, ...beside].map(exists))).not.toContain(true);
      expect(await Promise.all(kept.map(exists))).not.toContain(false);
      expect(collection.clips.map((clip) => clip.name)).toEqual(["clip"]);
      await rm(root, { recursive: true, force: true });
   });
   it("copies capture details from a clip's tag, and guesses them only for AcroClip's own clips", async () => {
      const root = await temporaryDirectory("acroclip-capture-details-");
      try {
         io.tags.set("Tagged.mp4", { version: 1, source: "Valorant", mode: "app", screen: "Screen 2", trigger: "tray", session: 1000 });
         await writeFile(join(root, "Tagged.mp4"), "tagged");
         await writeFile(join(root, "Foreign.mp4"), "foreign");
         const service = new CollectionService({ assumeCapture: () => ({ mode: "screen", screen: "Screen 1" }) });
         await service.open(root);
         await writeFile(join(root, "Ours.mp4"), "ours");
         await service.registerRecording(join(root, "Ours.mp4"), "Desktop");
         const capture = (name: string) => service.clips.find((clip) => clip.name === name)?.capture;
         expect(capture("Tagged")).toEqual({ mode: "app", screen: "Screen 2", trigger: "tray", session: 1000 });
         expect(capture("Ours")).toEqual({ mode: "screen", screen: "Screen 1" });
         expect(capture("Foreign")).toBeUndefined();
         // The guess is stored once, so a different setup later doesn't relabel the clip.
         const reopened = new CollectionService({ assumeCapture: () => ({ mode: "auto", screen: "Screen 3" }) });
         await reopened.open(root);
         expect(reopened.clips.find((clip) => clip.name === "Ours")?.capture).toEqual({ mode: "screen", screen: "Screen 1" });
      } finally {
         io.tags.clear();
         await rm(root, { recursive: true, force: true });
      }
   });
   it("tells opened from watched, and keeps clips opened before that difference watched", async () => {
      const root = await temporaryDirectory("acroclip-watched-");
      try {
         const service = new CollectionService();
         await service.open(root);
         for (const name of ["Before", "Opened", "Watched"]) {
            await writeFile(join(root, `${name}.mp4`), name);
            await service.registerRecording(join(root, `${name}.mp4`), "Desktop");
         }
         const id = (name: string) => service.clips.find((clip) => clip.name === name)!.id;
         const watched = (collection: CollectionService) => Object.fromEntries(collection.clips.map((clip) => [clip.name, clip.watched]));
         await service.markViewed(id("Before"));
         const path = join(root, ".acroclip", "collection.json");
         const { watchedTracked, ...older } = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
         expect(watchedTracked).toBe(true);
         await writeFile(path, JSON.stringify(older));

         const updated = new CollectionService({ version: "2.0.0" });
         await updated.open(root);
         await updated.markViewed(id("Opened"));
         await updated.markWatched(id("Watched"));
         expect(JSON.parse(await readFile(`${path}.pre-update`, "utf8"))).toEqual(older);
         expect(watched(updated)).toEqual({ Before: true, Opened: false, Watched: true });
         expect(updated.untouched(id("Opened"))).toBe(false);
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(watched(reopened)).toEqual({ Before: true, Opened: false, Watched: true });
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("gives a cut made in another app the tags, notes, game and date of its clip", async () => {
      const root = await temporaryDirectory("acroclip-outside-cut-");
      const savedAt = Date.UTC(2026, 9, 18);
      const cuts = ["Ace (Trim).mp4", "Ace (Trim) (2).mp4", "Best bit.mp4"];
      const strangers = ["Ace on Mirage.mp4", "Ace (long).mp4", "Other (1).mp4"];
      try {
         io.tags.set("Ace.mp4", { version: 1, source: "Valorant", application: { id: "valorant", name: "Valorant" }, mode: "auto", savedAt });
         io.tags.set("Best bit.mp4", { version: 1, source: "Valorant", savedAt });
         for (const name of [...cuts, ...strangers]) io.durations.set(name, name === "Ace (long).mp4" ? 12 : 4);
         await writeFile(join(root, "Ace.mp4"), "ace");
         const service = new CollectionService();
         await service.open(root);
         const { id } = service.clips[0]!;
         await service.createCategory("Clutch");
         await service.tagClips([id], service.categories[0]!.id, true);
         await service.setNotes(id, "Round 12");
         for (const name of [...cuts, ...strangers]) await writeFile(join(root, name), name);
         await service.scan();
         const clip = (file: string) => service.clips.find((item) => item.relativePath === file);
         for (const name of cuts)
            expect(clip(name), name).toMatchObject({
               source: "Valorant",
               applicationId: "valorant",
               createdAt: savedAt,
               notes: "Round 12",
               categories: [service.categories[0]!.id],
               capture: { mode: "auto" },
            });
         for (const name of strangers) expect(clip(name), name).toMatchObject({ source: "Unknown", categories: [] });
         expect(clip("Ace.mp4")).toMatchObject({ id, duration: 10 });

         io.tags.delete("Ace.mp4");
         io.durations.set("Ace.mp4", 6);
         await writeFile(join(root, "Ace.mp4"), "ace, shortened in place");
         await service.scan();
         expect(clip("Ace.mp4")).toMatchObject({ source: "Valorant", createdAt: savedAt, duration: 6, categories: [service.categories[0]!.id] });
      } finally {
         io.tags.clear();
         io.durations.clear();
         await rm(root, { recursive: true, force: true });
      }
   });
   it("names the game and recording time of Medal clips, also in a library that already lists them, and keeps both through a rename", async () => {
      const root = await temporaryDirectory("acroclip-medal-");
      const metadata = join(root, ".acroclip", "collection.json");
      const recorded = new Date(2025, 7, 6, 17, 42, 0, 123).getTime();
      try {
         await mkdir(join(root, "Counter-Strike 2"));
         await mkdir(join(root, "Edits"));
         const files = {
            [join("Counter-Strike 2", "MedalTVCounterStrike220250806174200123.mp4")]: "Counter-Strike 2",
            [join("Edits", "MedalTVCounterStrike220250806174200123-trim-1754500000000.mp4")]: "Counter-Strike 2",
            "MedalTVScreenRecording20250806174200123.mp4": "Desktop",
         };
         for (const path of [...Object.keys(files), "Other.mp4"]) await writeFile(join(root, path), path);
         const service = new CollectionService({ assumeCapture: () => ({ mode: "auto" }) });
         await service.open(root);
         const shown = () =>
            Object.fromEntries(service.clips.map(({ relativePath, source, createdAt, capture }) => [relativePath, { source, createdAt, capture }]));
         const expected = Object.fromEntries(Object.entries(files).map(([path, source]) => [path, { source, createdAt: recorded, capture: undefined }]));
         expect(shown()).toMatchObject({ ...expected, "Other.mp4": { source: "Unknown" } });

         const earlier = JSON.parse(await readFile(metadata, "utf8")) as { clips: Array<{ source: string; createdAt: number; recorder?: string }> };
         for (const clip of earlier.clips) {
            Object.assign(clip, { source: "Unknown", createdAt: Date.now() });
            delete clip.recorder;
         }
         await writeFile(metadata, JSON.stringify(earlier));
         await service.open(root);
         expect(shown()).toMatchObject(expected);

         const [path] = Object.keys(files) as [string];
         await service.edits.renameClip(service.clips.find((clip) => clip.relativePath === path)!.id, "Ace");
         await service.open(root);
         expect(service.clips.find((clip) => clip.name === "Ace")).toMatchObject({ source: "Counter-Strike 2", createdAt: recorded });
         expect(service.clips.filter((clip) => clip.capture)).toEqual([]);
         const written = await readFile(metadata, "utf8");
         await service.open(root);
         expect(await readFile(metadata, "utf8")).toBe(written);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("dates a copied video by when it was recorded, also in a library that dated it by the copy", async () => {
      const root = await temporaryDirectory("acroclip-copied-dates-");
      const recorded = new Date(2025, 6, 12, 21, 30);
      const unset = new Date(0);
      try {
         for (const [name, changed] of [
            ["Copied.mp4", recorded],
            ["Unset.mp4", unset],
         ] as const) {
            await writeFile(join(root, name), name);
            await utimes(join(root, name), changed, changed);
         }
         const createdAt = (service: CollectionService, name: string) => service.clips.find((clip) => clip.name === name)?.createdAt;
         const service = new CollectionService();
         await service.open(root);
         expect(createdAt(service, "Copied")).toBe(recorded.getTime());
         if (process.platform === "win32") expect(createdAt(service, "Unset")).toBeGreaterThan(recorded.getTime());

         const path = join(root, ".acroclip", "collection.json");
         const metadata = JSON.parse(await readFile(path, "utf8")) as { clips: Array<{ name: string; createdAt: number }> };
         const copied = metadata.clips.find((clip) => clip.name === "Copied")!;
         copied.createdAt = Number((await stat(join(root, "Copied.mp4"), { bigint: true })).birthtimeMs);
         await writeFile(path, JSON.stringify(metadata));
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(createdAt(reopened, "Copied")).toBe(recorded.getTime());
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("lists a video it can't read, without trying it again until the file changes", async () => {
      const root = await temporaryDirectory("acroclip-unreadable-");
      const later = Date.now() + 120_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
      let probes = 0;
      io.beforeProbe = async () => void probes++;
      try {
         await writeFile(join(root, "Broken.mp4"), "half a recording");
         const warnings: string[] = [];
         const service = new CollectionService({ onWarning: (text, level) => level !== "log" && warnings.push(text) });
         await service.open(root);
         await service.refresh();
         await service.refresh();
         expect(service.clips.map((clip) => [clip.name, clip.availability])).toEqual([["Broken", "unreadable"]]);
         expect([probes, warnings]).toEqual([1, []]);

         await writeFile(join(root, "Broken.mp4"), "still half, but another half");
         await service.refresh();
         expect(probes).toBe(2);
         await rename(join(root, "Broken.mp4"), join(root, "Whole.mp4"));
         await service.refresh();
         expect(service.clips.map((clip) => [clip.name, clip.availability])).toEqual([["Whole", undefined]]);
      } finally {
         clock.mockRestore();
         io.beforeProbe = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
   it("takes a new name from a file renamed outside the app, and keeps the clip", async () => {
      const root = await temporaryDirectory("acroclip-outside-rename-");
      try {
         await writeFile(join(root, "Unknown 2026-10-18 19-39-27.mp4"), "isolated video");
         const service = new CollectionService();
         await service.open(root);
         const id = service.clips[0]!.id;
         await service.createCategory("Keep");
         await service.tagClips([id], service.categories[0]!.id, true);
         await mkdir(join(root, "Desktop"));
         await rename(join(root, "Unknown 2026-10-18 19-39-27.mp4"), join(root, "Desktop", "Desktop 2026-10-18 19-39-27.mp4"));
         await service.scan();
         expect(service.clips).toHaveLength(1);
         expect(service.clips[0]).toMatchObject({ id, name: "Desktop 2026-10-18 19-39-27", categories: [service.categories[0]!.id] });
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips[0]).toMatchObject({ id, name: "Desktop 2026-10-18 19-39-27" });
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("retains rapid category toggles without opening a separate editor", async () => {
      const root = await temporaryDirectory("acroclip-category-toggles-");
      try {
         await writeFile(join(root, "Moment.mp4"), "moment");
         const service = new CollectionService();
         await service.open(root);
         await service.createCategory("First");
         await service.createCategory("Second");
         const clip = service.clips[0]!,
            first = service.categories[0]!.id,
            second = service.categories[1]!.id;
         await Promise.all([service.tagClips([clip.id], first, true), service.tagClips([clip.id], second, true)]);
         expect(new Set(service.clips[0]!.categories)).toEqual(new Set([first, second]));
         await service.tagClips([clip.id], first, false);
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips[0]!.categories).toEqual([second]);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps notes through a rename and a scan, and removes them when they're emptied", async () => {
      const root = await temporaryDirectory("acroclip-notes-");
      try {
         await writeFile(join(root, "Moment.mp4"), "moment");
         const service = new CollectionService();
         await service.open(root);
         const id = service.clips[0]!.id;
         await Promise.all([service.scan(), service.setNotes(id, "First ace\nSend to the group\n")]);
         await service.edits.renameClip(id, "Ace");
         await service.scan();
         expect(service.clips[0]).toMatchObject({ name: "Ace", notes: "First ace\nSend to the group" });
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips[0]!.notes).toBe("First ace\nSend to the group");
         await reopened.setNotes(id, " \n");
         expect(reopened.clips[0]).not.toHaveProperty("notes");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("moves mixed folder contents and preserves clip and shareable associations after reopening", async () => {
      const root = await temporaryDirectory("acroclip-folder-move-");
      try {
         await mkdir(join(root, "Games", "Empty"), { recursive: true });
         await writeFile(join(root, "Games", "Moment.mp4"), "original moment");
         await writeFile(join(root, "Games", "notes.txt"), "keep these notes");
         const service = new CollectionService();
         await service.open(root);
         const id = service.clips[0]!.id;
         await service.createCategory("Keep");
         const category = service.categories[0]!.id;
         await service.tagClips([id], category, true);
         await service.createShareable(id, 1);
         const share = service.clips[0]!.shareables[0]!;
         const destination = await service.edits.createFolder("", "Archive");
         expect(await service.edits.renameFolder("Games", "Highlights")).toBe("Highlights");
         expect(await service.edits.moveFolder("Highlights", destination)).toBe("Archive/Highlights");
         expect(await readFile(join(root, "Archive", "Highlights", "notes.txt"), "utf8")).toBe("keep these notes");
         expect((await stat(join(root, "Archive", "Highlights", "Empty"))).isDirectory()).toBe(true);
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips[0]).toMatchObject({ id, categories: [category], path: join(root, "Archive", "Highlights", "Moment.mp4") });
         expect(reopened.clips[0]!.shareables).toMatchObject([{ id: share.id, path: share.path }]);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("requires a fresh contents review before moving a changed folder", async () => {
      const root = await temporaryDirectory("acroclip-reviewed-move-");
      try {
         await mkdir(join(root, "Source"));
         await mkdir(join(root, "Target"));
         await writeFile(join(root, "Source", "notes.txt"), "original");
         const service = new CollectionService();
         await service.open(root);
         const reviewed = await service.edits.inspectFolder("Source");
         await writeFile(join(root, "Source", "new.txt"), "added after review");
         await expect(service.edits.moveFolder("Source", "Target", reviewed.fingerprint)).rejects.toThrow("contents changed");
         expect(await readFile(join(root, "Source", "notes.txt"), "utf8")).toBe("original");
         const fresh = await service.edits.inspectFolder("Source");
         expect(await service.edits.moveFolder("Source", "Target", fresh.fingerprint)).toBe("Target/Source");
         expect(await readFile(join(root, "Target", "Source", "new.txt"), "utf8")).toBe("added after review");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("moves one clip without overwriting a conflict and keeps shareables linked", async () => {
      const root = await temporaryDirectory("acroclip-single-move-");
      try {
         await mkdir(join(root, "Target"));
         await writeFile(join(root, "First.mp4"), "first original");
         await writeFile(join(root, "Second.mp4"), "second original");
         await writeFile(join(root, "Target", "Second.mp4"), "existing destination");
         const service = new CollectionService();
         await service.open(root);
         const first = service.clips.find((clip) => clip.path === join(root, "First.mp4"))!;
         const second = service.clips.find((clip) => clip.path === join(root, "Second.mp4"))!;
         await service.createShareable(first.id, 1);
         const share = service.clips.find((clip) => clip.id === first.id)!.shareables[0]!;
         expect(await service.edits.moveClips([first.id], "Target")).toBe(1);
         await expect(service.edits.moveClips([second.id], "Target")).rejects.toThrow("already exists");
         expect(await readFile(second.path, "utf8")).toBe("second original");
         expect(await readFile(join(root, "Target", "Second.mp4"), "utf8")).toBe("existing destination");
         expect(service.clips.find((clip) => clip.id === first.id)!.shareables[0]!.path).toBe(share.path);
         expect(await service.edits.moveClips([first.id], "Target")).toBe(0);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("moves, tags and deletes several clips, carrying on past the ones it can't", async () => {
      const workspace = await temporaryDirectory("acroclip-several-");
      const root = join(workspace, "collection");
      const bin = join(workspace, "bin");
      try {
         await Promise.all([mkdir(join(root, "Target"), { recursive: true }), mkdir(bin)]);
         const names = ["A", "B", "C"];
         for (const name of names) await writeFile(join(root, `${name}.mp4`), `video ${name}`);
         await writeFile(join(root, "Target", "B.mp4"), "already here");
         const service = new CollectionService();
         await service.open(root);
         const ids = names.map((name) => service.clips.find((clip) => clip.path === join(root, `${name}.mp4`))!.id);
         const category = await service.createCategory("Keep");
         await service.tagClips(ids, category, true);
         const moved: string[] = [];
         await expect(service.edits.moveClips(ids, "Target", (id) => moved.push(id))).rejects.toThrow("already exists");
         expect(moved).toEqual([ids[0], ids[2]]);
         expect(ids.map((id) => service.clip(id)!.path)).toEqual([join(root, "Target", "A.mp4"), join(root, "B.mp4"), join(root, "Target", "C.mp4")]);

         const trash = async (path: string) => {
            if (path.endsWith("C.mp4")) throw new Error("The bin is full.");
            await rename(path, join(bin, basename(path)));
         };
         await expect(
            service.deleteFiles(
               ids.map((id) => ({ id })),
               trash
            )
         ).rejects.toThrow("The bin is full.");
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clip(ids[2]!)).toMatchObject({ path: join(root, "Target", "C.mp4"), categories: [category] });
         expect(reopened.clips).toHaveLength(2);
         expect(await readFile(join(root, "Target", "B.mp4"), "utf8")).toBe("already here");
      } finally {
         await rm(workspace, { recursive: true, force: true });
      }
   });
   it("deletes shareables without the trash, unless the clip's own video is gone", async () => {
      const root = await temporaryDirectory("acroclip-delete-shareables-");
      try {
         for (const name of ["A", "B"]) await writeFile(join(root, `${name}.mp4`), `video ${name}`);
         const service = new CollectionService();
         await service.open(root);
         const trashed: string[] = [];
         const trash = async (path: string) => {
            trashed.push(path);
            await rm(path);
         };
         const a = service.clips.find((clip) => clip.name === "A")!;
         const b = service.clips.find((clip) => clip.name === "B")!;
         const share = async (id: string) => {
            await service.createShareable(id, 1);
            return service.clip(id)!.shareables[0]!;
         };

         const first = await share(a.id);
         await service.deleteFiles([{ id: a.id, shareableId: first.id }], trash);
         await expect(readFile(first.path)).rejects.toThrow("ENOENT");
         expect(service.clip(a.id)!.shareables).toEqual([]);
         expect(trashed).toEqual([]);

         const second = await share(a.id);
         await expect(service.deleteFiles([{ id: a.id }], () => Promise.reject(new Error("The bin is full.")))).rejects.toThrow("The bin is full.");
         expect(service.clip(a.id)!.shareables).toEqual([second]);
         await service.deleteFiles([{ id: a.id }], trash);
         await expect(readFile(second.path)).rejects.toThrow("ENOENT");
         expect(service.clip(a.id)).toBeUndefined();
         expect(trashed).toEqual([a.path]);

         const last = await share(b.id);
         await rm(b.path);
         await service.deleteFiles([{ id: b.id, scope: "shareables" }], trash);
         expect(trashed).toEqual([a.path, last.path]);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("remembers clips on their way to the trash until they're gone or brought back", async () => {
      const root = await temporaryDirectory("acroclip-deleting-");
      try {
         for (const name of ["A", "B"]) await writeFile(join(root, `${name}.mp4`), `video ${name}`);
         const service = new CollectionService();
         await service.open(root);
         const ids = service.clips.map((clip) => clip.id);
         await service.setDeleting(ids, true);
         expect(service.untouched(ids[0]!)).toBe(false);
         await service.setDeleting([ids[1]!], false);
         let left: string[] = [];
         const reopened: CollectionService = new CollectionService({ onOpen: () => (left = reopened.deleting) });
         await reopened.open(root);
         expect(left).toEqual([ids[0]]);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("rechecks deletion contents and trashes the entire directory, including unsupported files", async () => {
      const workspace = await temporaryDirectory("acroclip-folder-trash-");
      const root = join(workspace, "collection");
      try {
         await mkdir(join(root, "Folder", "Empty"), { recursive: true });
         await writeFile(join(root, "Folder", "Moment.mp4"), "moment");
         await writeFile(join(root, "Folder", "notes.txt"), "notes");
         const service = new CollectionService();
         await service.open(root);
         const before = await service.edits.inspectFolder("Folder");
         expect(before).toMatchObject({ clips: 1, otherFiles: 1, folders: 1 });
         await writeFile(join(root, "Folder", "new.txt"), "new file after confirmation");
         const trash = vi.fn((path: string) => rename(path, join(workspace, "trashed")));
         await expect(service.edits.trashFolder("Folder", before.fingerprint, trash)).rejects.toThrow("contents changed");
         expect(trash).not.toHaveBeenCalled();
         const current = await service.edits.inspectFolder("Folder");
         await service.edits.trashFolder("Folder", current.fingerprint, trash);
         expect(await readFile(join(workspace, "trashed", "notes.txt"), "utf8")).toBe("notes");
         expect(service.clips).toHaveLength(0);
         expect(service.folders).not.toContain("Folder");
      } finally {
         await rm(workspace, { recursive: true, force: true });
      }
   });
   it("rejects traversal, metadata folders, links, self moves and existing destinations", async () => {
      const workspace = await temporaryDirectory("acroclip-folder-boundaries-");
      const root = join(workspace, "collection");
      try {
         await mkdir(join(root, "Games", "Nested"), { recursive: true });
         await mkdir(join(root, "Existing"));
         await mkdir(join(workspace, "outside"));
         await symlink(join(workspace, "outside"), join(root, "Link"), process.platform === "win32" ? "junction" : "dir");
         const service = new CollectionService();
         await service.open(root);
         await expect(service.edits.createFolder("../outside", "New")).rejects.toThrow(libraryMessages.outside);
         await expect(service.edits.createFolder(".acroclip", "New")).rejects.toThrow(libraryMessages.outside);
         await expect(service.edits.createFolder("Link", "New")).rejects.toThrow("isn't a folder in your collection");
         await expect(service.edits.renameFolder("", "Root")).rejects.toThrow(libraryMessages.outside);
         await expect(service.edits.renameFolder("Games", "Existing")).rejects.toThrow("already exists");
         await expect(service.edits.renameFolder("Games", "../../escaped")).rejects.toThrow("Folder names can't");
         await expect(stat(join(workspace, "..", "escaped"))).rejects.toThrow();
         await expect(service.edits.moveFolder("Games", "Games/Nested")).rejects.toThrow("itself");
         await expect(service.edits.createFolder("", "Existing")).rejects.toThrow("already exists");
         expect((await stat(join(root, "Games", "Nested"))).isDirectory()).toBe(true);
      } finally {
         await rm(workspace, { recursive: true, force: true });
      }
   });
});

describe("damaged metadata action identity", () => {
   it("retains separate identities for identical copies while recovering a moved original", async () => {
      const root = await temporaryDirectory("acroclip-identical-copies-");
      try {
         const original = join(root, "original.mp4");
         const copy = join(root, "copy.mp4");
         await writeFile(original, "identical file content");
         await writeFile(copy, "identical file content");
         const collection = new CollectionService();
         await collection.open(root);
         const originalId = collection.clips.find((clip) => clip.path === original)!.id;
         const copyId = collection.clips.find((clip) => clip.path === copy)!.id;
         expect(copyId).not.toBe(originalId);
         await collection.createCategory("Saved association");
         const categoryId = collection.categories[0]!.id;
         await collection.tagClips([originalId], categoryId, true);
         const moved = join(root, "moved.mp4");
         await rename(original, moved);
         await collection.scan();
         expect(collection.clips.find((clip) => clip.path === moved)).toMatchObject({ id: originalId, categories: [categoryId] });
         expect(collection.clips.find((clip) => clip.path === copy)).toMatchObject({ id: copyId, categories: [] });
         expect(collection.clips).toHaveLength(2);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });

   it("keeps verified shareables and categories accessible when their original disappears, then restores the same clip", async () => {
      const root = await temporaryDirectory("acroclip-missing-original-");
      try {
         const original = join(root, "Moment.mp4");
         await writeFile(original, "original moment");
         const collection = new CollectionService();
         await collection.open(root);
         const id = collection.clips[0]!.id;
         await collection.createCategory("Best moments");
         await collection.tagClips([id], collection.categories[0]!.id, true);
         await collection.createShareable(id, 1);
         const share = collection.clips[0]!.shareables[0]!;
         const shareBytes = await readFile(share.path);
         await rm(original);
         await collection.scan();
         expect(collection.clips).toHaveLength(1);
         const missing = collection.clips[0]!;
         expect(missing.id).toBe(id);
         expect(missing.originalMissing).toBe(true);
         expect(missing.categories).toEqual([collection.categories[0]!.id]);
         expect(missing.shareables).toEqual([share]);
         expect(await collection.playback(share.path)).toMatch(/^file:/);
         expect(await collection.edits.filesForDeletion({ id: id })).toEqual([share.path]);
         await expect(collection.createShareable(id, 1)).rejects.toThrow(libraryMessages.originalMissing);
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips[0]?.id).toBe(id);
         expect(reopened.clips[0]?.originalMissing).toBe(true);
         await writeFile(original, "original moment");
         await reopened.scan();
         expect(reopened.clips[0]?.id).toBe(id);
         expect(reopened.clips[0]?.originalMissing).toBeUndefined();
         expect(reopened.clips[0]?.categories).toEqual(missing.categories);
         expect(reopened.clips[0]?.shareables).toEqual([share]);
         expect(await readFile(share.path)).toEqual(shareBytes);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("recovers duplicate IDs before displayed A can rename, delete or export B", async () => {
      const root = await temporaryDirectory("acroclip-duplicate-ids-");
      try {
         const a = join(root, "A.mp4");
         const b = join(root, "B.mp4");
         await writeFile(a, "original A");
         await writeFile(b, "original B");
         const collection = new CollectionService();
         await collection.open(root);
         const metadata = join(root, ".acroclip", "collection.json");
         const valid = await readFile(metadata, "utf8");
         const damaged = JSON.parse(valid) as { clips: { id: string; relativePath: string }[] };
         const recordA = damaged.clips.find((clip) => clip.relativePath === "A.mp4")!;
         const recordB = damaged.clips.find((clip) => clip.relativePath === "B.mp4")!;
         recordA.id = recordB.id;
         damaged.clips = [recordB, recordA];
         await writeFile(`${metadata}.bak`, valid);
         await writeFile(metadata, JSON.stringify(damaged));
         const recovered = new CollectionService();
         await recovered.open(root);
         const displayedA = recovered.clips.find((clip) => clip.relativePath === "A.mp4")!;
         expect(await recovered.edits.filesForDeletion({ id: displayedA.id })).toEqual([await realpath(a)]);
         expect(recovered.warnings).toContain("Collection info was restored from its backup. Recent tag or shareable changes may be missing.");
         io.exported = [];
         await recovered.createShareable(displayedA.id, 1);
         expect(io.exported).toEqual([await realpath(a)]);
         expect(recovered.jobs.at(-1)?.state).toBe("complete");
         await recovered.edits.renameClip(displayedA.id, "Renamed A");
         expect(await readFile(join(root, "Renamed A.mp4"), "utf8")).toBe("original A");
         expect(await readFile(b, "utf8")).toBe("original B");
         expect(await recovered.edits.filesForDeletion({ id: displayedA.id })).toEqual([
            await realpath(join(root, "Renamed A.mp4")),
            recovered.clips.find((clip) => clip.id === displayedA.id)!.shareables[0]!.path,
         ]);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps duplicate metadata untouched when no recovery copy is valid", async () => {
      const root = await temporaryDirectory("acroclip-duplicate-unrecoverable-");
      try {
         await writeFile(join(root, "A.mp4"), "original A");
         await writeFile(join(root, "B.mp4"), "original B");
         const collection = new CollectionService();
         await collection.open(root);
         const metadata = join(root, ".acroclip", "collection.json");
         const damaged = JSON.parse(await readFile(metadata, "utf8")) as { clips: { id: string }[] };
         damaged.clips[1]!.id = damaged.clips[0]!.id;
         const bytes = JSON.stringify(damaged);
         await writeFile(metadata, bytes);
         await writeFile(`${metadata}.bak`, bytes);
         const recovered = new CollectionService();
         await recovered.open(root);
         expect(new Set(recovered.clips.map((clip) => clip.id)).size).toBe(2);
         expect(recovered.warnings).toContain(
            "Collection info is damaged. Your videos still play, but tags and shareables are locked so the backup stays intact."
         );
         await expect(recovered.edits.renameClip(recovered.clips[0]!.id, "Changed")).rejects.toThrow("collection info is damaged");
         await expect(recovered.createShareable(recovered.clips[0]!.id, 1)).rejects.toThrow("collection info is damaged");
         expect(await readFile(metadata, "utf8")).toBe(bytes);
         expect(await readFile(`${metadata}.bak`, "utf8")).toBe(bytes);
         expect(await readFile(join(root, "A.mp4"), "utf8")).toBe("original A");
         expect(await readFile(join(root, "B.mp4"), "utf8")).toBe("original B");
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
});

describe("collection ownership boundaries", () => {
   const root = resolve("isolated-collection");
   it("rejects traversal and sibling folders with matching prefixes", () => {
      expect(withinRoot(root, join(root, "..", "other", "clip.mp4"))).toBe(false);
      expect(withinRoot(root, `${root}-other/clip.mp4`)).toBe(false);
   });
});

describe("collection scan cost and fresh action checks", () => {
   it("shows completed custom saving names, hides native in-progress files, and honors verified completed metadata", async () => {
      const root = await temporaryDirectory("acroclip-saving-names-");
      try {
         const completed = join(
            root,
            previewFilename(
               { ...defaultPreferences, filenamePreset: "custom", filenameTemplate: "{source}.saving.{date}" },
               "Desktop",
               new Date("2026-10-12T12:00:00Z")
            )
         );
         await writeFile(completed, "complete recording");
         await writeFile(`${completed}.saving.mp4`, "in-progress bytes");
         const collection = new CollectionService();
         await collection.open(root);
         expect(collection.clips.map((clip) => clip.path)).toEqual([await realpath(completed)]);
         const id = collection.clips[0]!.id;
         await collection.edits.renameClip(id, "Completed.mp4.saving");
         expect(collection.clips).toHaveLength(1);
         expect(collection.clips[0]?.id).toBe(id);
         expect(collection.clips[0]?.path).toBe(await realpath(join(root, "Completed.mp4.saving.mp4")));
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips).toHaveLength(1);
         expect(reopened.clips[0]?.id).toBe(id);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("registers consecutive recordings after a watcher scan took an older directory snapshot", async () => {
      const root = await temporaryDirectory("acroclip-registration-");
      let release: (() => void) | undefined;
      try {
         const collection = new CollectionService();
         await collection.open(root);
         await writeFile(join(root, "existing.mp4"), "older media");
         const held = new Promise<void>((resolve) => {
            release = resolve;
         });
         let entered: (() => void) | undefined;
         const scanning = new Promise<void>((resolve) => {
            entered = resolve;
         });
         io.beforeProbe = async () => {
            io.beforeProbe = undefined;
            entered?.();
            await held;
         };
         const scan = vi.spyOn(collection, "scan");
         const watcher = collection.scan();
         await scanning;
         const first = join(root, "first.mkv");
         const second = join(root, "second.mkv");
         await writeFile(first, "first saved recording");
         await writeFile(second, "second saved recording");
         const registrations = Promise.all([
            collection.registerRecording(first, "First application"),
            collection.registerRecording(second, "Second application"),
         ]);
         await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(3));
         release?.();
         const clips = await registrations;
         await watcher;
         expect(clips.map((clip) => clip.source)).toEqual(["First application", "Second application"]);
         expect(collection.clips).toHaveLength(3);
         expect(collection.warnings).toEqual([]);
      } finally {
         release?.();
         io.beforeProbe = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
});

describe("collection folders", () => {
   it("lists empty hierarchy and ignores directory links outside the collection", async () => {
      const root = await temporaryDirectory("acroclip-folders-"),
         outside = await temporaryDirectory("acroclip-outside-");
      try {
         await mkdir(join(root, "Games", "Empty"), { recursive: true });
         await mkdir(join(root, "Other", "Empty"), { recursive: true });
         await symlink(outside, join(root, "Outside"), process.platform === "win32" ? "junction" : "dir");
         const service = new CollectionService();
         await service.open(root);
         expect(service.folders).toEqual(["Games", "Games/Empty", "Other", "Other/Empty"]);
         expect(service.clips).toEqual([]);
         await rm(join(root, "Games", "Empty"), { recursive: true });
         await service.scan();
         expect(service.folders).not.toContain("Games/Empty");
      } finally {
         await rm(root, { recursive: true, force: true });
         await rm(outside, { recursive: true, force: true });
      }
   });
});

describe.runIf(process.platform !== "win32" && process.getuid?.() !== 0)("folders only the system can open", () => {
   it("opens a collection at the root of a drive, where lost+found can't be read", async () => {
      const root = await temporaryDirectory("acroclip-drive-");
      const locked = join(root, "lost+found");
      try {
         await mkdir(locked, { mode: 0 });
         await writeFile(join(root, "Moment.mp4"), "moment");
         const collection = new CollectionService();
         await collection.open(root);
         expect(collection.clips.map((clip) => clip.name)).toEqual(["Moment"]);
         expect(collection.folders).toEqual([]);
         await collection.refresh([locked]);
         expect(collection.phase).toBe("ready");
      } finally {
         await chmod(locked, 0o700);
         await rm(root, { recursive: true, force: true });
      }
   });
});

describe("collection change polling", () => {
   it("keeps unchanged polls silent and imports nested additions, in-place changes, moves and removals", async () => {
      const root = await temporaryDirectory("acroclip-poll-");
      const onChange = vi.fn();
      try {
         const file = join(root, "First.mp4");
         await writeFile(file, "first");
         const collection = new CollectionService({ onChange });
         await collection.open(root);
         const first = collection.clips;
         onChange.mockClear();
         io.identities = io.writes = 0;
         const poll = collection.refresh();
         expect(collection.refresh()).toBe(poll);
         await poll;
         await collection.refresh();
         expect(collection.clips).toBe(first);
         expect(onChange).not.toHaveBeenCalled();
         expect(io.identities).toBe(0);
         expect(io.writes).toBe(0);

         await mkdir(join(root, "Nested"));
         const added = join(root, "Nested", "Second.mp4");
         await writeFile(added, "second");
         await collection.refresh();
         expect(collection.folders).toEqual(["Nested"]);
         expect(collection.clips).toHaveLength(2);
         const id = collection.clips.find((clip) => clip.path === added)!.id;
         await rename(added, join(root, "Moved.mp4"));
         await collection.refresh();
         expect(collection.clips.find((clip) => clip.name === "Moved")?.id).toBe(id);
         await writeFile(file, "changed in place without changing directory entries");
         await collection.refresh();
         expect(collection.clips.find((clip) => clip.path === file)?.size).toBe(51);
         await rm(join(root, "Moved.mp4"));
         await collection.refresh();
         expect(collection.clips).toHaveLength(1);
         onChange.mockClear();
         await collection.refresh();
         expect(onChange).not.toHaveBeenCalled();
         const metadataPath = join(root, ".acroclip", "collection.json");
         await rm(metadataPath);
         await collection.refresh();
         expect((await stat(metadataPath)).size).toBeGreaterThan(0);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("follows files and swapped folders when it only looks at the paths that changed", async () => {
      const root = await temporaryDirectory("acroclip-changed-paths-");
      try {
         for (const folder of ["One", "Two"]) {
            await mkdir(join(root, folder));
            await writeFile(join(root, folder, "Moment.mp4"), `video in ${folder}`);
         }
         const service = new CollectionService();
         await service.open(root);
         const idIn = (folder: string) => service.clips.find((clip) => clip.path === join(root, folder, "Moment.mp4"))?.id;
         const [one, two] = [idIn("One")!, idIn("Two")!];

         await rename(join(root, "One"), join(root, "Spare"));
         await rename(join(root, "Two"), join(root, "One"));
         await rename(join(root, "Spare"), join(root, "Two"));
         await service.refresh([join(root, "One"), join(root, "Two")]);
         expect([idIn("One"), idIn("Two")]).toEqual([two, one]);

         const deep = join(root, "New", "Deeper", "Late.mp4");
         await mkdir(join(root, "New", "Deeper"), { recursive: true });
         await writeFile(deep, "late");
         await service.refresh([deep]);
         expect(service.folders).toEqual(expect.arrayContaining(["New", "New/Deeper"]));
         expect(service.clips.map((clip) => clip.path)).toContain(deep);

         await rm(join(root, "New"), { recursive: true });
         await service.refresh([join(root, "New")]);
         expect(service.folders).toEqual(["One", "Two"]);
         expect(service.clips).toHaveLength(2);
      } finally {
         await rm(root, { recursive: true, force: true });
      }
   });
   it("skips a video deleted mid-scan without warning or keeping a record of it", async () => {
      const root = await temporaryDirectory("acroclip-vanished-");
      try {
         const collection = new CollectionService();
         await collection.open(root);
         await writeFile(join(root, "Gone.mp4"), "deleted while scanning");
         io.beforeProbe = async () => {
            io.beforeProbe = undefined;
            await rm(join(root, "Gone.mp4"));
            throw new Error("No such file or directory");
         };
         await collection.refresh();
         expect(collection.clips).toHaveLength(0);
         expect(collection.warnings).toEqual([]);
         const stored = JSON.parse(await readFile(join(root, ".acroclip", "collection.json"), "utf8")) as { clips: unknown[] };
         expect(stored.clips).toHaveLength(0);
      } finally {
         io.beforeProbe = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
   it("follows the worker limit down and back up while it reads new videos", async () => {
      const root = await temporaryDirectory("acroclip-workers-");
      try {
         for (let index = 0; index < 30; index++) await writeFile(join(root, `Clip ${index}.mp4`), `video ${index}`);
         const limits = [3, 1, 3];
         const most = [0, 0, 0];
         let started = 0,
            reading = 0;
         const stage = () => Math.min(2, Math.floor(started / 10));
         io.beforeProbe = async () => {
            reading++;
            // The first few of a stage can overlap reads the previous limit allowed.
            if (started % 10 > 3) most[stage()] = Math.max(most[stage()]!, reading);
            started++;
            await new Promise((done) => setTimeout(done, 5));
            reading--;
         };
         const collection = new CollectionService({ scanConcurrency: () => limits[stage()]! });
         await collection.open(root);
         expect(collection.clips).toHaveLength(30);
         expect(most).toEqual(limits);
         await collection.previews.thumbnailsSettled();
      } finally {
         io.beforeProbe = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
   it("keeps one clip when a scan runs while the clip is being renamed", async () => {
      const root = await temporaryDirectory("acroclip-rename-race-");
      try {
         await writeFile(join(root, "Before.mp4"), "renamed clip");
         const collection = new CollectionService();
         await collection.open(root);
         const id = collection.clips[0]!.id;
         let scanning: Promise<unknown> | undefined;
         io.afterLink = async () => {
            io.afterLink = undefined;
            // Both names exist now. A scan that lists them here would take the new one for a second clip.
            scanning = collection.scan();
            await new Promise((resolve) => setTimeout(resolve, 100));
         };
         await collection.edits.renameClip(id, "After");
         await scanning;
         await collection.scan();
         expect(collection.clips.map((clip) => [clip.id, clip.name])).toEqual([[id, "After"]]);
         const reopened = new CollectionService();
         await reopened.open(root);
         expect(reopened.clips.map((clip) => clip.id)).toEqual([id]);
      } finally {
         io.afterLink = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
   it("opens another collection after a metadata write failed", async () => {
      const first = await temporaryDirectory("acroclip-failed-write-");
      const second = await temporaryDirectory("acroclip-after-failed-write-");
      try {
         const collection = new CollectionService();
         await collection.open(first);
         io.writeFailure = Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
         await expect(collection.createCategory("Full")).rejects.toThrow("No space left");
         await writeFile(join(second, "Clip.mp4"), "clip");
         await collection.open(second);
         expect(collection.clips).toHaveLength(1);
      } finally {
         io.writeFailure = undefined;
         await rm(first, { recursive: true, force: true });
         await rm(second, { recursive: true, force: true });
      }
   });
   it("does not swallow additions arriving during a scan", async () => {
      const root = await temporaryDirectory("acroclip-poll-race-");
      try {
         const collection = new CollectionService();
         await collection.open(root);
         await writeFile(join(root, "First.mp4"), "first");
         io.beforeProbe = async () => {
            io.beforeProbe = undefined;
            await writeFile(join(root, "During scan.mp4"), "arrived after discovery");
         };
         await collection.refresh();
         expect(collection.clips).toHaveLength(1);
         await collection.refresh();
         expect(collection.clips).toHaveLength(2);
      } finally {
         io.beforeProbe = undefined;
         await rm(root, { recursive: true, force: true });
      }
   });
});
