import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pickWithinBudget, prepareRealCopy, realCopyBudget } from "./real-copy";

let base: string;
const real = () => ({ profile: join(base, "real-profile"), collection: join(base, "real-clips") });

beforeEach(async () => {
   base = await mkdtemp(join(tmpdir(), "real-copy-"));
   const { profile, collection } = real();
   await mkdir(join(profile, "Cache"), { recursive: true });
   await mkdir(join(collection, ".acroclip", "playback"), { recursive: true });
   await mkdir(join(collection, "Game"), { recursive: true });
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({ collection, setupComplete: true, audioSources: [{ executable: "C:\\Games\\game.exe" }] })
   );
   await writeFile(join(profile, "Cache", "data"), "chromium cache");
   await writeFile(
      join(collection, ".acroclip", "collection.json"),
      JSON.stringify({ clips: [{ relativePath: "Game/new.mp4", absolutePath: join(collection, "Game", "new.mp4") }] })
   );
   await writeFile(join(collection, ".acroclip", "playback", "big.mp4"), "regenerable");
   await writeFile(join(collection, "Game", "new.mp4"), "n".repeat(600));
   await writeFile(join(collection, "old.mp4"), "o".repeat(600));
   await utimes(join(collection, "old.mp4"), new Date(2020, 0, 1), new Date(2020, 0, 1));
   vi.stubEnv("ACROCLIP_REAL_PROFILE", profile);
});
afterEach(async () => {
   vi.unstubAllEnvs();
   await rm(base, { recursive: true, force: true });
});

it("reads the budget from the flag", () => {
   expect(realCopyBudget(["--demo"])).toBeNull();
   expect(realCopyBudget(["--real-copy"])).toBe(10 * 1024 ** 3);
   expect(realCopyBudget(["--real-copy=0"])).toBe(0);
   expect(realCopyBudget(["--real-copy=all"])).toBe(Number.POSITIVE_INFINITY);
});

it("copies metadata and the clips that fit, leaving placeholders for the rest, with every stored path in the copy", async () => {
   const copy = await prepareRealCopy(1000, join(base, "copy"));
   const preferences = JSON.parse(await readFile(join(copy.profile, "preferences.json"), "utf8"));
   expect(preferences.collection).toBe(copy.collection);
   expect(preferences.audioSources[0].executable).toBe("C:\\Games\\game.exe");
   const collection = JSON.parse(await readFile(join(copy.collection, ".acroclip", "collection.json"), "utf8"));
   expect(collection.clips[0].absolutePath).toBe(join(copy.collection, "Game", "new.mp4"));
   await expect(stat(join(copy.collection, "Game", "new.mp4"))).resolves.toBeTruthy();
   expect(JSON.parse(await readFile(join(copy.root, "placeholders.json"), "utf8"))).toEqual(["old.mp4"]);
   expect((await stat(join(copy.collection, "old.mp4"))).size).toBe(600);
   await expect(stat(join(copy.collection, ".acroclip", "playback", "big.mp4"))).rejects.toThrow();
   await expect(stat(join(copy.profile, "Cache"))).rejects.toThrow();
   expect(copy.env["ACROCLIP_REAL_COPY_ORIGINALS"]).toContain(real().collection);
});

it("refreshes edits in the copy from the real data and leaves the originals alone", async () => {
   const { profile, collection } = real();
   const before = await readFile(join(profile, "preferences.json"), "utf8");
   const copy = await prepareRealCopy(0, join(base, "copy"));
   await writeFile(join(copy.collection, ".acroclip", "collection.json"), "{}");
   await writeFile(join(copy.collection, "stray.mp4"), "made in the copy");
   await prepareRealCopy(0, join(base, "copy"));
   expect(JSON.parse(await readFile(join(copy.collection, ".acroclip", "collection.json"), "utf8")).clips).toHaveLength(1);
   await expect(stat(join(copy.collection, "stray.mp4"))).rejects.toThrow();
   expect(await readFile(join(profile, "preferences.json"), "utf8")).toBe(before);
   expect(JSON.parse(await readFile(join(collection, ".acroclip", "collection.json"), "utf8")).clips[0].absolutePath).toBe(join(collection, "Game", "new.mp4"));
});

it("refuses a copy inside the originals", async () => {
   await expect(prepareRealCopy(0, join(real().collection, "copy"))).rejects.toThrow("overlaps");
});

it("refuses to follow a linked folder in the copy to the originals", async () => {
   const { collection } = real();
   await prepareRealCopy(0, join(base, "copy"));
   await rm(join(base, "copy", "collection"), { recursive: true });
   await symlink(collection, join(base, "copy", "collection"), "junction");
   await writeFile(join(collection, "stray.mp4"), "the user's own file");
   await expect(prepareRealCopy(0, join(base, "copy"))).rejects.toThrow("Refusing");
   expect(await readFile(join(collection, "stray.mp4"), "utf8")).toBe("the user's own file");
});

it("replaces a hard link to an original with a real copy", async () => {
   const { collection } = real();
   const copy = await prepareRealCopy(Infinity, join(base, "copy"));
   await rm(join(copy.collection, "old.mp4"));
   await link(join(collection, "old.mp4"), join(copy.collection, "old.mp4"));
   await prepareRealCopy(Infinity, join(base, "copy"));
   await writeFile(join(copy.collection, "old.mp4"), "edited in the copy");
   expect(await readFile(join(collection, "old.mp4"), "utf8")).toBe("o".repeat(600));
});

it("keeps a placeholder's edges and MP4 index, so it identifies as the real clip", async () => {
   const { collection } = real();
   const sized = (type: string, body: Buffer) => {
      const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type, "latin1"), body]);
      bytes.writeUInt32BE(bytes.length, 0);
      return bytes;
   };
   const mdat = sized("mdat", Buffer.alloc(2 * 1024 * 1024, 7));
   const moov = sized("moov", Buffer.alloc(400 * 1024, 9));
   const tail = Buffer.alloc(1000, 3);
   const video = Buffer.concat([sized("ftyp", Buffer.alloc(24, 1)), mdat, moov, sized("free", tail)]);
   await writeFile(join(collection, "big.mp4"), video);
   const copy = await prepareRealCopy(1000, join(base, "copy"));
   const stub = await readFile(join(copy.collection, "big.mp4"));
   expect(stub.length).toBe(video.length);
   const moovAt = 32 + mdat.length;
   expect(stub.subarray(0, 256 * 1024).equals(video.subarray(0, 256 * 1024))).toBe(true);
   expect(stub.subarray(moovAt, moovAt + moov.length).equals(moov)).toBe(true);
   expect(stub.subarray(-256 * 1024).equals(video.subarray(-256 * 1024))).toBe(true);
   expect(stub[1024 * 1024]).toBe(0);
});

it("spreads the budget over game folders, newest first", () => {
   const file = (mtimeMs: number) => ({ path: "", size: 10, mtimeMs });
   const files = new Map([
      [join("A", "1.mp4"), file(5)],
      [join("A", "2.mp4"), file(4)],
      [join("A", "3.mp4"), file(3)],
      [join("B", "1.mp4"), file(1)],
   ]);
   expect([...pickWithinBudget(files, 20)].sort()).toEqual([join("A", "1.mp4"), join("B", "1.mp4")]);
});
