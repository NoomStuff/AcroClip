import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareRealCopy, realCopyBudget } from "./real-copy";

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

it("copies metadata and the newest clips that fit, pointing every stored path at the copy", async () => {
   const copy = await prepareRealCopy(1000, join(base, "copy"));
   const preferences = JSON.parse(await readFile(join(copy.profile, "preferences.json"), "utf8"));
   expect(preferences.collection).toBe(copy.collection);
   expect(preferences.audioSources[0].executable).toBe("C:\\Games\\game.exe");
   const collection = JSON.parse(await readFile(join(copy.collection, ".acroclip", "collection.json"), "utf8"));
   expect(collection.clips[0].absolutePath).toBe(join(copy.collection, "Game", "new.mp4"));
   await expect(stat(join(copy.collection, "Game", "new.mp4"))).resolves.toBeTruthy();
   await expect(stat(join(copy.collection, "old.mp4"))).rejects.toThrow();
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
