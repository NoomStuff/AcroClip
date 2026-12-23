import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchFolders } from "./watch-tree";

const folderWatches = async () => {
   const files = await Promise.all((await readdir("/proc/self/fdinfo")).map((name) => readFile(`/proc/self/fdinfo/${name}`, "utf8").catch(() => "")));
   return files.join("\n").match(/^inotify /gm)?.length ?? 0;
};

describe.runIf(process.platform === "linux")("watching folders", () => {
   let workspace: string;
   let root: string;
   let seen: Set<string>;
   let watcher: { close(): void } | undefined;
   const failed = vi.fn();
   beforeEach(async () => {
      workspace = await realpath(await mkdtemp(join(tmpdir(), "acroclip-watch-")));
      root = join(workspace, "collection");
      seen = new Set();
      failed.mockReset();
      for (const folder of ["One", "Two/Deep", ".acroclip/thumbnails"]) await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, "One/clip.mp4"), "one");
   });
   afterEach(async () => {
      watcher?.close();
      watcher = undefined;
      await chmod(join(root, "Locked"), 0o700).catch(() => undefined);
      await rm(workspace, { recursive: true, force: true });
   });
   const start = () => (watcher = watchFolders(root, (path) => seen.add(path === null ? "?" : relative(root, path)), failed));
   const reported = async (action: () => Promise<unknown>, ...paths: string[]) => {
      seen.clear();
      await action();
      await vi.waitFor(() => expect([...seen]).toEqual(expect.arrayContaining(paths)));
   };

   it("watches folders instead of files and leaves AcroClip's own folder alone", async () => {
      const before = await folderWatches();
      start();
      expect((await folderWatches()) - before).toBe(4);
      await writeFile(join(root, ".acroclip/thumbnails/a.jpg"), "a");
      await reported(() => writeFile(join(root, "Two/Deep/new.mp4"), "a"), "Two/Deep/new.mp4");
      expect([...seen].filter((path) => path.startsWith(".acroclip"))).toEqual([]);
      watcher?.close();
      expect(await folderWatches()).toBe(before);
   });

   it("keeps following a file that was replaced or deleted", async () => {
      start();
      const clip = join(root, "One/clip.mp4");
      await writeFile(join(workspace, "other.mp4"), "other");
      await reported(() => rename(join(workspace, "other.mp4"), clip), "One/clip.mp4");
      await reported(() => writeFile(clip, "changed"), "One/clip.mp4");
      await reported(() => rm(clip), "One/clip.mp4");
      await reported(() => writeFile(clip, "again"), "One/clip.mp4");
      expect(failed).not.toHaveBeenCalled();
   });

   it("follows folders that are added, moved in, and swapped", async () => {
      start();
      await reported(() => mkdir(join(root, "New/Nested"), { recursive: true }), "New");
      await reported(() => writeFile(join(root, "New/Nested/a.mp4"), "a"), "New/Nested/a.mp4");
      await mkdir(join(workspace, "Outside/Inner"), { recursive: true });
      await reported(() => rename(join(workspace, "Outside"), join(root, "Moved")), "Moved");
      await reported(() => writeFile(join(root, "Moved/Inner/b.mp4"), "b"), "Moved/Inner/b.mp4");
      await reported(
         async () => {
            await rename(join(root, "One"), join(root, "Swap"));
            await rename(join(root, "Two"), join(root, "One"));
            await rename(join(root, "Swap"), join(root, "Two"));
         },
         "One",
         "Two"
      );
      await reported(() => writeFile(join(root, "One/Deep/c.mp4"), "c"), "One/Deep/c.mp4");
      await reported(() => writeFile(join(root, "Two/clip.mp4"), "d"), "Two/clip.mp4");
      await reported(() => rename(join(root, "Moved"), join(workspace, "Gone")), "Moved");
      seen.clear();
      await writeFile(join(workspace, "Gone/Inner/b.mp4"), "outside");
      await reported(() => writeFile(join(root, "Two/last.mp4"), "e"), "Two/last.mp4");
      expect([...seen].filter((path) => !path.startsWith("Two"))).toEqual([]);
      expect(failed).not.toHaveBeenCalled();
   });

   it.runIf(process.getuid?.() !== 0)("skips a folder it can't open", async () => {
      await mkdir(join(root, "Locked"), { mode: 0 });
      start();
      await reported(() => writeFile(join(root, "One/new.mp4"), "a"), "One/new.mp4");
   });
});
