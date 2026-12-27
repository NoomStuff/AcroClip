import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { CollectionService } from "./collection";
import type { StoredClip } from "./collection-metadata";
import type * as mediaOperations from "./media";

vi.mock("./media", async (original) => ({
   ...(await original<typeof mediaOperations>()),
   probe: () => Promise.resolve({ duration: 10, width: 640, height: 360, frameRate: 30, videoCodec: "h264", tracks: [] }),
   createThumbnail: (_source: string, output: string) => writeFile(output, "fixture thumbnail"),
}));

const icon = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
let parent: string;
let child: string;
const infoPath = (root: string) => join(root, ".acroclip", "collection.json");
const info = async (root: string) => JSON.parse(await readFile(infoPath(root), "utf8")) as { clips: StoredClip[]; carryFrom?: string };
const clipAt = (service: CollectionService, relativePath: string) => {
   const clip = service.clips.find((entry) => entry.relativePath.replaceAll("\\", "/") === relativePath);
   if (!clip) throw new Error(`No clip at ${relativePath}`);
   return clip;
};
const tagsOf = (service: CollectionService, relativePath: string) =>
   clipAt(service, relativePath).categories.map((id) => service.categories.find((category) => category.id === id)?.name);

beforeEach(async () => {
   parent = await realpath(await mkdtemp(join(os.tmpdir(), "acroclip-carry-")));
   child = join(parent, "Screen");
   await mkdir(child);
   await writeFile(join(child, "Ace.mp4"), "ace");
   await writeFile(join(child, "Plain.mp4"), "plain");
});
afterEach(() => rm(parent, { recursive: true, force: true }));

describe("switching to another folder with the same clips", () => {
   it("brings tags, notes, thumbnail, game and date to the parent folder, and leaves the old folder's info alone", async () => {
      await mkdir(join(parent, "Other"));
      await writeFile(join(parent, "Other", "Ace.mp4"), "a different ace");
      const carried: number[] = [];
      const service = new CollectionService({ onCarried: (clips) => carried.push(clips) });
      await service.open(child);
      await service.registerRecording(join(child, "Ace.mp4"), "Valorant", { id: "a".repeat(64), name: "Valorant", icon });
      const { id } = clipAt(service, "Ace.mp4");
      await service.createCategory("Clutch", "#ff8800", "star", id);
      await service.setNotes(id, "Round 12");
      await service.setCover(id, 4);
      const { createdAt } = clipAt(service, "Ace.mp4");
      const before = await readFile(infoPath(child), "utf8");

      await service.open(parent);
      expect(clipAt(service, "Screen/Ace.mp4")).toMatchObject({
         source: "Valorant",
         applicationId: "a".repeat(64),
         notes: "Round 12",
         cover: 4,
         createdAt,
      });
      expect(service.categories).toMatchObject([{ name: "Clutch", color: "#ff8800", icon: "star" }]);
      expect(tagsOf(service, "Screen/Ace.mp4")).toEqual(["Clutch"]);
      expect(clipAt(service, "Other/Ace.mp4")).toMatchObject({ categories: [], source: "Unknown" });
      expect(clipAt(service, "Other/Ace.mp4").notes).toBeUndefined();
      expect(service.applicationIcons).toEqual({ ["a".repeat(64)]: icon });
      expect(await readFile(infoPath(child), "utf8")).toBe(before);
      expect(carried).toEqual([1]);
      expect((await info(parent)).carryFrom).toBeUndefined();
   });
   it("keeps what a clip already has here, and doesn't bring back what was emptied, however often the folder changes", async () => {
      const service = new CollectionService();
      await service.open(parent);
      await service.createCategory("Mine", "#ff8800", "tag", clipAt(service, "Screen/Ace.mp4").id);
      await service.open(child);
      expect(tagsOf(service, "Ace.mp4")).toEqual(["Mine"]);
      await service.createCategory("Later", "#ff8800", "tag", clipAt(service, "Ace.mp4").id);
      await service.setNotes(clipAt(service, "Ace.mp4").id, "From the subfolder");
      await service.createCategory("Plain", "#ff8800", "tag", clipAt(service, "Plain.mp4").id);

      await service.open(parent);
      expect(tagsOf(service, "Screen/Ace.mp4")).toEqual(["Mine"]);
      expect(clipAt(service, "Screen/Ace.mp4").notes).toBe("From the subfolder");
      expect(tagsOf(service, "Screen/Plain.mp4")).toEqual(["Plain"]);
      const plain = clipAt(service, "Screen/Plain.mp4");
      await service.tagClips([plain.id], plain.categories[0]!, false);
      await service.setNotes(clipAt(service, "Screen/Ace.mp4").id, "");

      await service.open(child);
      expect(tagsOf(service, "Ace.mp4")).toEqual(["Mine", "Later"]);
      await service.open(parent);
      expect(tagsOf(service, "Screen/Plain.mp4")).toEqual([]);
      expect(clipAt(service, "Screen/Ace.mp4").notes).toBeUndefined();
      const settled = await readFile(infoPath(parent), "utf8");
      await service.open(child);
      await service.open(parent);
      expect((await info(parent)).clips).toEqual((JSON.parse(settled) as { clips: StoredClip[] }).clips);
   });
   it("doesn't guess how a renamed Medal clip was captured", async () => {
      await writeFile(join(child, "MedalTVRoblox20250806174200123.mp4"), "medal");
      const service = new CollectionService({ assumeCapture: () => ({ mode: "auto" }) });
      await service.open(child);
      await service.edits.renameClip(clipAt(service, "MedalTVRoblox20250806174200123.mp4").id, "Obby");
      await service.open(parent);
      expect(clipAt(service, "Screen/Obby.mp4").source).toBe("Roblox");
      expect(clipAt(service, "Screen/Obby.mp4").capture).toBeUndefined();
   });
   it("matches copies by what's in them, each to its own place", async () => {
      const copy = await realpath(await mkdtemp(join(os.tmpdir(), "acroclip-carry-copy-")));
      try {
         for (const folder of ["A", "B"]) {
            await mkdir(join(parent, folder));
            await mkdir(join(copy, folder));
            await writeFile(join(parent, folder, "Same.mp4"), "one recording twice");
            await copyFile(join(parent, folder, "Same.mp4"), join(copy, folder, "Same.mp4"));
         }
         await copyFile(join(child, "Ace.mp4"), join(copy, "Renamed.mp4"));
         await writeFile(join(copy, "Plain.mp4"), "another recording with that name");
         const service = new CollectionService();
         await service.open(parent);
         await service.createCategory("Second", "#ff8800", "tag", clipAt(service, "B/Same.mp4").id);
         await service.createCategory("Ace", "#ff8800", "tag", clipAt(service, "Screen/Ace.mp4").id);
         await service.createCategory("Plain", "#ff8800", "tag", clipAt(service, "Screen/Plain.mp4").id);
         await service.open(copy);
         expect(["A/Same.mp4", "B/Same.mp4", "Renamed.mp4", "Plain.mp4"].map((path) => tagsOf(service, path))).toEqual([[], ["Second"], ["Ace"], []]);
         expect(service.categories.map((category) => category.name).sort()).toEqual(["Ace", "Second"]);
      } finally {
         await rm(copy, { recursive: true, force: true });
      }
   });
   it("finishes on the next open when the old folder couldn't be read during the switch", async () => {
      const service = new CollectionService();
      await service.open(child);
      await service.createCategory("Clutch", "#ff8800", "tag", clipAt(service, "Ace.mp4").id);
      const away = new CollectionService({
         onChange: () => undefined,
         beforeClose: () => rename(join(child, ".acroclip"), join(parent, ".away")),
      });
      await away.open(child);
      await away.open(parent);
      expect(tagsOf(away, "Screen/Ace.mp4")).toEqual([]);
      await rename(join(parent, ".away"), join(child, ".acroclip"));
      const restarted = new CollectionService();
      await restarted.open(parent);
      expect(tagsOf(restarted, "Screen/Ace.mp4")).toEqual(["Clutch"]);
      expect((await info(parent)).carryFrom).toBeUndefined();
   });
});
