import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { replaceFile } from "./file-ops";

const folders: string[] = [];
afterEach(async () => {
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

it("replaces a clip the player is still reading", async () => {
   const folder = await mkdtemp(join(tmpdir(), "acroclip-replace-"));
   folders.push(folder);
   const clip = join(folder, "clip.mp4");
   const staged = join(folder, ".acroclip-trim.mp4");
   await writeFile(clip, Buffer.alloc(1 << 16, 1));
   await writeFile(staged, "trimmed");
   const reader = createReadStream(clip, { highWaterMark: 16 });
   reader.pause();
   await new Promise((resolve) => reader.once("open", resolve));
   try {
      await replaceFile(staged, clip);
   } finally {
      reader.destroy();
   }
   expect(await readFile(clip, "utf8")).toBe("trimmed");
   expect(await readdir(folder)).toEqual(["clip.mp4"]);
});

it("keeps the clip when the replacement is missing", async () => {
   const folder = await mkdtemp(join(tmpdir(), "acroclip-replace-"));
   folders.push(folder);
   const clip = join(folder, "clip.mp4");
   await writeFile(clip, "original");
   await expect(replaceFile(join(folder, "missing.mp4"), clip)).rejects.toThrow();
   expect(await readFile(clip, "utf8")).toBe("original");
   expect(await readdir(folder)).toEqual(["clip.mp4"]);
});
