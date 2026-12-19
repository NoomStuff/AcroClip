import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { FolderContents } from "../shared/types";
import type { ClipTrims } from "./clip-trims";
import { collectionFolder, folderContents, folderName } from "./collection-folders";
import { supportedVideos, withinRoot } from "./collection-files";
import type { CollectionFiles } from "./collection-files";
import type { MetadataStore, StoredFile } from "./collection-metadata";
import type { JobRunner } from "./collection-jobs";
import { normal, publishWithoutOverwrite } from "./file-ops";

export interface EditHost {
   files: CollectionFiles;
   store: MetadataStore;
   jobs: JobRunner;
   trims: ClipTrims;
   /** Runs `action` alone, with thumbnails paused, then writes the metadata and scans. */
   changeFiles<T>(action: () => Promise<T>): Promise<T>;
   beforeFolderChange?: (() => void) | undefined;
}

const collectionPath = (root: string, path: string) => relative(root, path).replaceAll("\\", "/");

/** A clip name that is also a valid file name on every platform. */
function clipName(name: string): string {
   const cleaned = name.trim();
   if (!cleaned || cleaned.length > 200) throw new Error("Choose a clip name between 1 and 200 characters.");
   if (
      /[<>:"/\\|?*]/.test(cleaned) ||
      [...cleaned].some((character) => character.charCodeAt(0) < 32) ||
      /[. ]$/.test(cleaned) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
   )
      throw new Error("That name contains characters reserved for files. Choose another name.");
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
         throw new Error("AcroClip manages this shareables folder. Choose another folder.");
      return folder;
   }
   private checkFolderJobs(): void {
      this.host.beforeFolderChange?.();
      if (this.host.jobs.pending.length) throw new Error("Finish or cancel shareable exports before changing folders.");
   }
   private checkClipJobs(id: string, action: string): void {
      if (this.host.jobs.busy(id)) throw new Error(`Wait for the shareable to finish, or cancel it, before ${action} this clip.`);
   }

   createFolder(parent: string, name: string): Promise<string> {
      return this.host.changeFiles(async () => {
         const destination = join(await this.checkedFolder(parent), folderName(name));
         try {
            await mkdir(destination);
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A file or folder with that name already exists.", { cause: error });
            throw error;
         }
         return collectionPath(this.host.files.root, destination);
      });
   }
   /** Renames a folder, or moves it into `parent`, carrying the clips and shareables inside along. */
   relocateFolder(path: string, parent?: string, name?: string, fingerprint?: string): Promise<string> {
      return this.host.changeFiles(async () => {
         const { files, store } = this.host;
         const root = files.root;
         this.checkFolderJobs();
         const source = await this.checkedFolder(path, false);
         if (fingerprint && (await folderContents(source, supportedVideos)).fingerprint !== fingerprint)
            throw new Error("The folder contents changed. Review the folder and try moving it again.");
         const targetParent = parent === undefined ? dirname(source) : await this.checkedFolder(parent);
         if (withinRoot(source, targetParent)) throw new Error("A folder can't move into itself or one of its subfolders.");
         const destination = join(targetParent, name === undefined ? basename(source) : folderName(name));
         if (normal(source) === normal(destination)) return collectionPath(root, source);
         try {
            await lstat(destination);
            throw new Error("A file or folder with that name already exists. Choose another name or destination.");
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
         }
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
      return this.host.changeFiles(async () => {
         const { files, store } = this.host;
         this.checkFolderJobs();
         const directory = await this.checkedFolder(path, false);
         if ((await folderContents(directory, supportedVideos)).fingerprint !== fingerprint)
            throw new Error("The folder contents changed. Review the folder and try deleting it again.");
         await trash(directory);
         store.data.clips = store.data.clips.filter((clip) => {
            clip.shareables = clip.shareables.filter((share) => !withinRoot(directory, resolve(files.root, share.relativePath)));
            return !withinRoot(directory, resolve(files.root, clip.relativePath)) || clip.shareables.length > 0;
         });
      });
   }

   moveClip(id: string, destination: string): Promise<boolean> {
      return this.host.changeFiles(async () => {
         const { files, store } = this.host;
         const target = await this.checkedFolder(destination);
         this.checkClipJobs(id, "moving");
         const stored = store.stored(id);
         const source = await files.resolve(stored);
         if (!source) throw new Error("The original video moved or changed. Refresh the library and try again.");
         const moved = join(target, basename(source));
         if (normal(moved) === normal(source)) return false;
         try {
            await publishWithoutOverwrite(source, moved);
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
               throw new Error("A file with this name already exists in the destination.", { cause: error });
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
      });
   }
   /** Renames the clip's video and its shareables together, or none of them. */
   async renameClip(id: string, name: string): Promise<void> {
      const cleaned = clipName(name);
      if (!this.host.store.writable) throw new Error("Renaming clips is locked while collection info is damaged.");
      this.checkClipJobs(id, "renaming");
      // Through the file queue, so a scan can't list both names midway and take the new one for another clip.
      return this.host.changeFiles(async () => {
         const { files, store } = this.host;
         this.checkClipJobs(id, "renaming");
         const stored = store.stored(id);
         const original = await files.resolve(stored);
         if (!original) throw new Error("The original video moved or changed. Try again after the library updates.");
         const moves: { file: StoredFile; source: string; destination: string; removed: boolean }[] = [];
         const addMove = (file: StoredFile, source: string, filename: string) => {
            const destination = join(dirname(source), filename);
            if (normal(destination) !== normal(source)) moves.push({ file, source, destination, removed: false });
         };
         addMove(stored, original, `${cleaned}${extname(original)}`);
         for (const share of stored.shareables) {
            const source = await files.resolve(share);
            if (!source) throw new Error("A shareable moved or changed. Try renaming again after the library updates.");
            addMove(share, source, `${cleaned}-${share.targetMB}MB-${share.id.slice(0, 8)}${extname(source)}`);
         }
         // Publish every destination before removing any source, so a collision leaves the group intact.
         const published: typeof moves = [];
         try {
            for (const move of moves) {
               await publishWithoutOverwrite(move.source, move.destination);
               published.push(move);
            }
         } catch (error) {
            for (const move of published) await rm(move.destination, { force: true });
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
               throw new Error("A video with that name already exists. Choose another name.", { cause: error });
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
            // Some files already have their new name, and the metadata must follow them.
            await store.write();
            throw error;
         }
         stored.name = cleaned;
         stored.editedAt ??= Date.now();
      });
   }

   /** The files to delete for a clip, one of its shareables, or all of its shareables. */
   async filesForDeletion(id: string, shareableId?: string, scope?: "shareables"): Promise<string[]> {
      const { files, store, trims } = this.host;
      this.checkClipJobs(id, "deleting");
      const stored = store.stored(id);
      const targets: StoredFile[] = shareableId
         ? stored.shareables.filter((share) => share.id === shareableId)
         : scope === "shareables"
           ? stored.shareables
           : [stored, ...stored.shareables];
      if (shareableId && !targets.length) throw new Error("That shareable no longer exists.");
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
   /** Forgets deleted files, and the clip once neither its video nor a shareable is left. */
   removeDeleted(id: string, paths: string[]): void {
      const { files, store } = this.host;
      const stored = store.stored(id);
      const deleted = new Set(paths.map((path) => normal(resolve(path))));
      stored.shareables = stored.shareables.filter((share) => !deleted.has(normal(resolve(files.root, share.relativePath))));
      if (deleted.has(normal(resolve(files.root, stored.relativePath))) && !stored.shareables.length)
         store.data.clips = store.data.clips.filter((clip) => clip.id !== id);
   }
}
