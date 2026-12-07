import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoudnessCache } from "./loudness-cache";

const folders: string[] = [];
async function cacheFile(): Promise<string> {
   const folder = await mkdtemp(join(tmpdir(), "acroclip-loudness-"));
   folders.push(folder);
   return join(folder, "loudness-cache.json");
}
afterEach(async () => {
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("stored loudness", () => {
   it("survives a restart and forgets a changed file", async () => {
      const file = await cacheFile();
      const first = new LoudnessCache(file);
      await first.set(LoudnessCache.key("c:\\clips\\a.mp4", 100, 5), [0.5, 1]);
      await first.flush();
      const second = new LoudnessCache(file);
      expect(await second.get(LoudnessCache.key("c:\\clips\\a.mp4", 100, 5))).toEqual([128 / 255, 1]);
      // A trim that replaced the file in place changes its size and time.
      expect(await second.get(LoudnessCache.key("c:\\clips\\a.mp4", 90, 6))).toBeUndefined();
   });
   it("starts empty from a damaged file", async () => {
      const file = await cacheFile();
      await writeFile(file, "{not json");
      expect(await new LoudnessCache(file).get("a")).toBeUndefined();
   });
});
