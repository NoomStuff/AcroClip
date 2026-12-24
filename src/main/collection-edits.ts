import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { FolderContents } from "../shared/types";
import type { ClipTrims } from "./clip-trims";
import { collectionFolder, folderContents, folderName } from "./collection-folders";
import { supportedVideos } from "./collection-files";
import type { CollectionFiles } from "./collection-files";
import type { MetadataStore, StoredFile } from "./collection-metadata";
import type { JobRunner } from "./collection-jobs";
import { normal, publishWithoutOverwrite, withinRoot } from "./file-ops";
import { libraryMessages } from "./library-messages";

/** A clip with its shareables, one of its shareables, or all of them. */
export interface Deletion {
   id: string;
   shareableId?: string | undefined;
   scope?: "shareables" | undefined;
}

interface EditHost {
   files: CollectionFiles;
   store: MetadataStore;
   jobs: JobRunner;
   trims: ClipTrims;
   /** Runs `action` alone, with thumbnails paused, then looks at the touched files and writes the metadata. */
   changeFiles<T>(action: (touch: (...paths: string[]) => void) => Promise<T>): Promise<T>;
   beforeFolderChange?: (() => void) | undefined;
}

const moveBatch = 25;
const collectionPath = (root: string, path: string) => relative(root, path).replaceAll("\\", "/");

/** A clip name that is also a valid file name on every platform. */
function clipName(name: string): string {
   const cleaned = name.trim();
   if (!cleaned || cleaned.length > 200) throw new Error("Clip names need 1 to 200 characters.");
   if (
      /[<>:"/\\|?*]/.test(cleaned) ||
      [...cleaned].some((character) => character.charCodeAt(0) < 32) ||
      /[. ]$/.test(cleaned) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
   )
      throw new Error("File names can't contain that. Leave out characters like / \\ : * ? and try again.");
   return cleaned;
}

/** Folder and clip file changes the user makes in the library, which keep clips' metadata attached to their files. */
export class CollectionEdits {
   private readonly host: EditHost;
   constructor(host: EditHost) {
      this.host = host;
   }

   private async checkedFolder(path: string, allowRoot = true): Promise<string> {
      const { files, store } = this.host;
      const folder = await collectionFolder(files.root, path, allowRoot);
      if (relative(files.root, folder).split(sep)[0]?.toLowerCase() === "shareables" && (await files.shareablesOwned(store.data.collectionId)))
         throw new Error("AcroClip keeps shareables in this folder. Choose another one.");
      return folder;
   }
   private checkFolderJobs(): void {
      this.host.beforeFolderChange?.();
      if (this.host.jobs.pending.length) throw new Error(libraryMessages.shareablesPending);
   }
   private checkClipJobs(id: string): void {
      if (this.host.jobs.busy(id)) throw new Error(libraryMessages.shareablePending);
   }

   createFolder(parent: string, name: string): Promise<string> {
      return this.host.changeFiles(async (touch) => {
         touch();
         const destination = join(await this.checkedFolder(parent), folderName(name));
         try {
            await mkdir(destination);
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(libraryMessages.nameTaken, { cause: error });
            throw error;
         }
         touch(destination);
         return collectionPath(this.host.files.root, destination);
      });
   }
   renameFolder(path: string, name: string): Promise<string> {
      return this.relocateFolder(path, undefined, name);
   }
   moveFolder(path: string, destination: string, fingerprint?: string): Promise<string> {
      return this.relocateFolder(path, destination, undefined, fingerprint);
   }
   /** Renames a folder, or moves it into `parent`, carrying the clips and shareables inside along. */
   private relocateFolder(path: string, parent?: string, name?: string, fingerprint?: string): Promise<string> {
      return this.host.changeFiles(async (touch) => {
         touch();
         const { files, store } = this.host;
         const root = files.root;
         this.checkFolderJobs();
         const source = await this.checkedFolder(path, false);
         if (fingerprint && (await folderContents(source, supportedVideos)).fingerprint !== fingerprint) throw new Error(libraryMessages.folderChanged);
         const targetParent = parent === undefined ? dirname(source) : await this.checkedFolder(parent);
         if (withinRoot(source, targetParent)) throw new Error("A folder can't move into itself or one of its subfolders.");
         const destination = join(targetParent, name === undefined ? basename(source) : folderName(name));
         if (normal(source) === normal(destination)) return collectionPath(root, source);
         try {
            await lstat(destination);
            throw new Error(libraryMessages.nameTaken);
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
         }
         touch(source, destination);
         await rename(source, destination);
         for (const clip of store.data.clips)
            for (const file of [clip, ...clip.shareables]) {
               const original = resolve(root, file.relativePath);
               if (!withinRoot(source, original)) continue;
               const moved = join(destination, relative(source, original));
               file.relativePath = relative(root, moved);
               file.absolutePath = moved;
            }
         return collectionPath(root, destination);
      });
   }
   async inspectFolder(path: string): Promise<FolderContents> {
      return folderContents(await this.checkedFolder(path, false), supportedVideos);
   }
   trashFolder(path: string, fingerprint: string, trash: (path: string) => Promise<void>): Promise<void> {
      return this.host.changeFiles(async (touch) => {
         touch(resolve(this.host.files.root, path));
         const { files, store } = this.host;
         this.checkFolderJobs();
         const directory = await this.checkedFolder(path, false);
         if ((await folderContents(directory, supportedVideos)).fingerprint !== fingerprint) throw new Error(libraryMessages.folderChanged);
         await trash(directory);
         store.data.clips = store.data.clips.filter((clip) => {
            clip.shareables = clip.shareables.filter((share) => !withinRoot(directory, resolve(files.root, share.relativePath)));
            return !withinRoot(directory, resolve(files.root, clip.relativePath)) || clip.shareables.length > 0;
         });
      });
   }

   /**
    * Moves clips into a folder and carries on past ones that can't, then reports the first failure. `moved` hears of each move.
    * Works in batches, because saving a clip waits for file changes and its footage slips away meanwhile.
    */
   async moveClips(ids: readonly string[], destination: string, moved?: (id: string) => void): Promise<number> {
      let count = 0;
      let failure: unknown;
      for (let start = 0; start < ids.length; start += moveBatch)
         await this.host.changeFiles(async (touch) => {
            touch();
            const target = await this.checkedFolder(destination);
            for (const id of ids.slice(start, start + moveBatch))
               try {
                  if (!(await this.moveClip(id, target, touch))) continue;
                  count++;
                  moved?.(id);
               } catch (error) {
                  failure ??= error;
               }
         });
      if (failure) throw failure;
      return count;
   }
   private async moveClip(id: string, target: string, touch: (...paths: string[]) => void): Promise<boolean> {
      const { files, store } = this.host;
      this.checkClipJobs(id);
      const stored = store.stored(id);
      const source = await files.resolve(stored);
      if (!source) throw new Error(libraryMessages.clipChanged);
      const moved = join(target, basename(source));
      if (normal(moved) === normal(source)) return false;
      touch(source, moved);
      try {
         await publishWithoutOverwrite(source, moved);
      } catch (error) {
         if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(libraryMessages.nameTaken, { cause: error });
         throw error;
      }
      try {
         await rm(source);
      } catch (error) {
         await rm(moved);
         throw error;
      }
      stored.relativePath = relative(files.root, moved);
      stored.absolutePath = moved;
      stored.editedAt ??= Date.now();
      return true;
   }
   /** Renames the clip's video and its shareables together, or none of them. */
   async renameClip(id: string, name: string): Promise<void> {
      const cleaned = clipName(name);
      if (!this.host.store.writable) throw new Error(libraryMessages.locked);
      this.checkClipJobs(id);
      // Through the file queue, so a scan can't list both names midway and take the new one for another clip.
      return this.host.changeFiles(async (touch) => {
         touch();
         const { files, store } = this.host;
         this.checkClipJobs(id);
         const stored = store.stored(id);
         const original = await files.resolve(stored);
         if (!original) throw new Error(libraryMessages.clipChanged);
         const moves: { file: StoredFile; source: string; destination: string; removed: boolean }[] = [];
         const addMove = (file: StoredFile, source: string, filename: string) => {
            const destination = join(dirname(source), filename);
            if (normal(destination) !== normal(source)) moves.push({ file, source, destination, removed: false });
         };
         addMove(stored, original, `${cleaned}${extname(original)}`);
         for (const share of stored.shareables) {
            const source = await files.resolve(share);
            if (!source) throw new Error(libraryMessages.shareableChanged);
            addMove(share, source, `${cleaned}-${share.targetMB}MB-${share.id.slice(0, 8)}${extname(source)}`);
         }
         for (const move of moves) touch(move.source, move.destination);
         // Publish every destination before removing any source, so a collision leaves the group intact.
         const published: typeof moves = [];
         try {
            for (const move of moves) {
               await publishWithoutOverwrite(move.source, move.destination);
               published.push(move);
            }
         } catch (error) {
            for (const move of published) await rm(move.destination, { force: true });
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(libraryMessages.nameTaken, { cause: error });
            throw error;
         }
         try {
            for (const move of moves) {
               await rm(move.source);
               move.removed = true;
               move.file.relativePath = relative(files.root, move.destination);
               move.file.absolutePath = move.destination;
            }
         } catch (error) {
            for (const move of moves) if (!move.removed) await rm(move.destination, { force: true });
            throw error;
         }
         stored.name = cleaned;
         stored.editedAt ??= Date.now();
      });
   }

   async filesForDeletion({ id, shareableId, scope }: Deletion): Promise<string[]> {
      const { files, store, trims } = this.host;
      this.checkClipJobs(id);
      const stored = store.stored(id);
      const targets: StoredFile[] = shareableId
         ? stored.shareables.filter((share) => share.id === shareableId)
         : scope === "shareables"
           ? stored.shareables
           : [stored, ...stored.shareables];
      if (shareableId && !targets.length) throw new Error("That shareable was already deleted.");
      const result: string[] = [];
      for (const file of targets) {
         const path = await files.resolve(file);
         if (path && withinRoot(files.root, path)) result.push(path);
      }
      // The untrimmed recording goes last, so it is only removed once the clip itself is gone.
      const untrimmed = !shareableId && scope !== "shareables" ? await trims.releasedBy(stored) : undefined;
      if (untrimmed) result.push(untrimmed);
      return [...new Set(result)];
   }
   /** The clip's shareables, which skip the trash because they can be made again. None once its video is gone, as they're the last copy. */
   async replaceable(id: string): Promise<Set<string>> {
      const { files, store } = this.host;
      const stored = store.stored(id);
      if (!(await files.resolve(stored))) return new Set();
      const paths = await Promise.all(stored.shareables.map((share) => files.resolve(share)));
      return new Set(paths.filter((path) => path !== undefined));
   }
   /** Forgets deleted files, and the clip once neither its video nor a shareable is left. */
   forget(id: string, paths: string[]): void {
      const { files, store } = this.host;
      const stored = store.stored(id);
      const deleted = new Set(paths.map((path) => normal(resolve(path))));
      stored.shareables = stored.shareables.filter((share) => !deleted.has(normal(resolve(files.root, share.relativePath))));
      if (deleted.has(normal(resolve(files.root, stored.relativePath))) && !stored.shareables.length)
         store.data.clips = store.data.clips.filter((clip) => clip.id !== id);
   }
}
