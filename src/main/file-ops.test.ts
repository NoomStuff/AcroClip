import { createReadStream } from "node:fs";
import type * as fileOperations from "node:fs/promises";
import { link, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { keepOriginal, linkWithoutOverwrite, moveWithoutOverwrite, replaceFile } from "./file-ops";

vi.mock("node:fs/promises", async (original) => {
   const fs = await original<typeof fileOperations>();
   return { ...fs, link: vi.fn(fs.link), rename: vi.fn(fs.rename) };
});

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

it.each([
   ["Linux", "EPERM"],
   ["macOS", "ENOTSUP"],
   ["Windows", "EISDIR"],
])("moves, copies and keeps clips on a drive where %s can't make hard links", async (_system, code) => {
   const folder = await mkdtemp(join(tmpdir(), "acroclip-linkless-"));
   folders.push(folder);
   const [clip, moved, copied, kept] = [join(folder, "clip.mp4"), join(folder, "moved.mp4"), join(folder, "copied.mp4"), join(folder, "kept.mp4")];
   await writeFile(clip, "recording");
   const refuse = () => vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error(`${code}: link`), { code }));
   refuse();
   vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("EBUSY: rename"), { code: "EBUSY" }));
   await moveWithoutOverwrite(clip, moved);
   refuse();
   await linkWithoutOverwrite(moved, copied);
   refuse();
   await expect(moveWithoutOverwrite(copied, moved)).rejects.toMatchObject({ code: "EEXIST" });
   refuse();
   await keepOriginal(copied, kept);
   expect((await readdir(folder)).sort()).toEqual(["kept.mp4", "moved.mp4"]);
   for (const file of [moved, kept]) expect(await readFile(file, "utf8")).toBe("recording");
});
