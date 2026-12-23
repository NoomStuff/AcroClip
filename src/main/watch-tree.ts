import { type FSWatcher, lstatSync, readdirSync, watch } from "node:fs";
import { basename, join, sep } from "node:path";
import { deniedFile, missingFile } from "./file-ops";

/** Reports each path that changes anywhere under `root`, or null when something changed without a name. */
export type WatchTree = (root: string, changed: (path: string | null) => void, failed: (error: Error) => void) => { close(): void };

const watchRecursive: WatchTree = (root, changed, failed) =>
   watch(root, { recursive: true, persistent: false }, (_event, name) => changed(name === null ? null : join(root, name))).on("error", failed);

/**
 * One inotify watch per folder already reports every file in it. Node's recursive watch on Linux adds one for
 * each file instead, which blocks the app while a large library opens, and it loses files that are replaced.
 */
export const watchFolders: WatchTree = (root, changed, failed) => {
   const folders = new Map<string, FSWatcher>();
   const unfollow = (path: string) => {
      for (const [folder, watcher] of folders)
         if (folder === path || folder.startsWith(path + sep)) {
            folders.delete(folder);
            watcher.close();
         }
   };
   const fail = (error: Error) => {
      unfollow(root);
      failed(error);
   };
   const follow = (path: string) => {
      try {
         // Watching before listing means a folder added in between is either listed or reported.
         const watcher = watch(path, { persistent: false }, (event, name) => {
            if (name === null) return changed(null);
            const target = join(path, name);
            changed(target);
            if (event === "rename") replaced(target);
         });
         folders.set(path, watcher.on("error", fail));
         for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory() && entry.name !== ".acroclip") follow(join(path, entry.name));
      } catch (error) {
         if (path === root || !(missingFile(error) || deniedFile(error))) throw error;
         unfollow(path);
      }
   };
   /** A name can now belong to another folder, whose own watch still reports the path it had before. */
   const replaced = (path: string) => {
      if (folders.has(path)) unfollow(path);
      try {
         if (basename(path) !== ".acroclip" && lstatSync(path).isDirectory()) follow(path);
      } catch (error) {
         if (!missingFile(error)) fail(error as Error);
      }
   };
   try {
      follow(root);
   } catch (error) {
      unfollow(root);
      throw error;
   }
   return { close: () => unfollow(root) };
};

export const watchTree: WatchTree = process.platform === "linux" ? watchFolders : watchRecursive;
