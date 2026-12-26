import type { BigIntStats, Dirent } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileStamp, supportedVideos } from "./collection-files";
import { mapConcurrent } from "./concurrent";
import { libraryMessages } from "./library-messages";
import { deniedFile, inFolder, missingFile, normal, withinRoot } from "./file-ops";

const outputTemporary = /^\.acroclip-((merge|trim)-)?[\da-f-]{36}(-\d+)?\.(mp4|mkv|mov|m4v|webm)$/i;
const savingName = /\.(mkv|mp4)\.saving\.(mkv|mp4)$/i;
const listedVideo = (name: string) => supportedVideos.has(extname(name).toLowerCase()) && !name.startsWith(".acroclip-");

export interface TreeFile {
   path: string;
   relativePath: string;
   stamp: string;
   size: number;
   /** When the video was recorded, as far as the file system knows. */
   createdAt: number;
   /** When this copy of the video was made, if that was later. */
   copiedAt?: number;
   /** When the file last changed or arrived here. */
   changedAt: number;
   /** Named like a recording in progress, so it's only a clip once metadata lists it. */
   saving: boolean;
   /** Why the file couldn't be read. */
   error?: unknown;
}
interface TreeFolder {
   path: string;
   relativePath: string;
   /** Tells a folder apart from another one that took its name. */
   identity: string;
   files: Map<string, TreeFile>;
   folders: Map<string, TreeFolder>;
}

interface TreeHost {
   /** Whether the root `shareables` folder is AcroClip's own, so its videos aren't clips. */
   shareablesOwned(): Promise<boolean>;
   /** Whether metadata lists a clip at this relative path. */
   registered(relativePath: string): boolean;
   /** Whether AcroClip is still writing this file. */
   active(path: string): boolean;
}

// Some archives and cameras leave a file's time at 1970 or 1980.
const earliestRecording = Date.UTC(1990);
/** Copying a video keeps when it was last changed, but the copy counts as created now. */
export function recordedAt({ birthtimeMs, mtimeMs }: Pick<BigIntStats, "birthtimeMs" | "mtimeMs">): Pick<TreeFile, "createdAt" | "copiedAt"> {
   const [created, changed] = [Number(birthtimeMs || mtimeMs), Number(mtimeMs)];
   return changed < created && changed >= earliestRecording ? { createdAt: changed, copiedAt: created } : { createdAt: created };
}

/**
 * The videos and folders in the collection as they were last seen. A full update looks at every file.
 * An update for named paths only looks at those, so one new clip costs the same in a small and a huge library.
 */
export class CollectionTree {
   private readonly host: TreeHost;
   private root: TreeFolder | undefined;
   private rootPath = "";
   private sharesOwned = false;
   /** Set while an update runs. One that fails leaves the tree unreliable, so the next one looks at everything. */
   private stale = true;
   private changed = false;
   constructor(host: TreeHost) {
      this.host = host;
   }

   reset(root: string): void {
      this.rootPath = root;
      this.root = undefined;
      this.stale = true;
   }

   /** Returns whether a clip, shareable or folder appeared, changed or went away. */
   async update(paths: ReadonlySet<string> | "all"): Promise<boolean> {
      const named = this.stale || !this.root ? "all" : paths;
      const interrupted = this.stale && !!this.root;
      this.stale = true;
      this.changed = interrupted;
      const owned = await this.host.shareablesOwned();
      if (owned !== this.sharesOwned) this.changed = true;
      this.sharesOwned = owned;
      if (named === "all") await this.readAll();
      else await this.look(named);
      this.stale = false;
      return this.changed;
   }

   /** A video by its path in the collection, including shareables in AcroClip's own folder. */
   file(relativePath: string): TreeFile | undefined {
      const parts = normal(relativePath).split(/[\\/]/);
      const name = parts.pop()!;
      return this.folder(parts)?.files.get(name);
   }
   /** Every video that could be a clip, and every folder, parents before what's in them. */
   list(): { files: TreeFile[]; folders: string[] } {
      const files: TreeFile[] = [];
      const folders: string[] = [];
      const visit = (folder: TreeFolder) => {
         if (folder.relativePath) folders.push(folder.relativePath.replaceAll("\\", "/"));
         for (const file of folder.files.values()) files.push(file);
         for (const child of folder.folders.values()) if (!this.isShares(child)) visit(child);
      };
      if (this.root) visit(this.root);
      return { files, folders };
   }

   private isShares(folder: TreeFolder): boolean {
      return this.sharesOwned && folder.relativePath === "shareables";
   }
   private folder(parts: readonly string[]): TreeFolder | undefined {
      let folder = this.root;
      for (const part of parts) folder = folder?.folders.get(part);
      return folder;
   }

   private async readAll(): Promise<void> {
      const root = await this.read(this.rootPath, "", this.root, "all");
      if (!root) throw new Error(libraryMessages.missing);
      this.root = root;
   }
   private async look(paths: ReadonlySet<string>): Promise<void> {
      const visits = new Map<TreeFolder, Set<string>>();
      const visit = (folder: TreeFolder, name: string) => {
         const names = visits.get(folder);
         if (names) names.add(name);
         else visits.set(folder, new Set([name]));
      };
      for (const path of paths) {
         if (!withinRoot(this.rootPath, path)) continue;
         const parts = normal(relative(this.rootPath, resolve(path)))
            .split(sep)
            .filter(Boolean);
         if (!parts.length || parts[0] === ".acroclip") continue;
         let depth = parts.length - 1;
         while (depth && !this.folder(parts.slice(0, depth))) depth--;
         visit(this.folder(parts.slice(0, depth))!, parts[depth]!);
      }
      // Subfolders first, since reading a parent keeps what the tree has of them.
      for (const [folder, names] of [...visits].sort(([a], [b]) => b.path.length - a.path.length)) {
         const next = await this.read(folder.path, folder.relativePath, folder, names);
         if (!next) return this.readAll();
         Object.assign(folder, next);
      }
   }

   /** Lists one folder. Videos and folders that `names` doesn't mention keep what the tree already knows about them. */
   private async read(path: string, relativePath: string, known: TreeFolder | undefined, names: ReadonlySet<string> | "all"): Promise<TreeFolder | undefined> {
      let entries: Dirent[];
      let identity: string;
      try {
         if (!withinRoot(this.rootPath, await realpath(path))) return this.gone(known);
         const info = await stat(path, { bigint: true });
         identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
         entries = await readdir(path, { withFileTypes: true });
      } catch (error) {
         if (!missingFile(error) && (!relativePath || known || !deniedFile(error))) throw error;
         return this.gone(known);
      }
      if (known?.identity !== identity) {
         this.changed = true;
         names = "all";
      }
      const listed = new Set(entries.map((entry) => normal(entry.name)));
      // A name that is in neither listing may be a spelling the file system reports differently, so check them all.
      if (names !== "all" && known) for (const name of names) if (!listed.has(name) && !known.files.has(name) && !known.folders.has(name)) names = "all";
      const mentioned = (name: string) => names === "all" || names.has(name);
      const folder: TreeFolder = { path, relativePath, identity, files: new Map(), folders: new Map() };
      const files: Array<{ key: string; name: string }> = [];
      const folders: Array<{ key: string; name: string }> = [];
      for (const entry of entries) {
         if (entry.isSymbolicLink() || entry.name === ".acroclip") continue;
         const key = normal(entry.name);
         if (entry.isDirectory()) folders.push({ key, name: entry.name });
         else if (!entry.isFile()) continue;
         else if (outputTemporary.test(entry.name)) {
            const leftover = join(path, entry.name);
            if (!this.host.active(leftover)) await rm(leftover, { force: true }).catch(() => undefined);
         } else if (listedVideo(entry.name)) files.push({ key, name: entry.name });
      }
      const read = await mapConcurrent(files, 8, ({ key, name }) => {
         const before = known?.files.get(key);
         return before && !mentioned(key) ? Promise.resolve(before) : this.readFile(path, relativePath, name, before);
      });
      for (const [index, { key }] of files.entries()) if (read[index]) folder.files.set(key, read[index]);
      for (const { key, name } of folders) {
         const before = known?.folders.get(key);
         // Only a full look goes into folders it knows. A changed name can still be another folder in its place.
         const inside = names === "all" ? "all" : new Set<string>();
         const child =
            before && !mentioned(key)
               ? before
               : await this.read(join(path, name), relativePath ? join(relativePath, name) : name, before, before ? inside : "all");
         if (child) folder.folders.set(key, child);
      }
      if (known) {
         for (const [key, file] of known.files) if (!folder.files.has(key)) this.noteFile(file);
         if ([...known.folders.keys()].some((key) => !folder.folders.has(key))) this.changed = true;
      }
      return folder;
   }
   private gone(known: TreeFolder | undefined): undefined {
      if (known) this.changed = true;
      return undefined;
   }
   private async readFile(directory: string, folder: string, name: string, before: TreeFile | undefined): Promise<TreeFile | undefined> {
      const path = inFolder(directory, name);
      const base = { path, relativePath: folder ? folder + sep + name : name, saving: savingName.test(name) };
      let file: TreeFile;
      try {
         const info = await stat(path, { bigint: true });
         file = {
            ...base,
            stamp: fileStamp(info),
            size: Number(info.size),
            ...recordedAt(info),
            changedAt: Math.max(Number(info.mtimeMs), Number(info.birthtimeMs)),
         };
      } catch (error) {
         if (missingFile(error)) return undefined;
         file = { ...base, stamp: "", size: 0, createdAt: 0, changedAt: 0, error };
      }
      if (before?.stamp === file.stamp && before.path === path) return before;
      this.noteFile(file);
      return file;
   }
   /** A recording in progress grows all the time, which changes nothing until metadata lists it. */
   private noteFile(file: TreeFile): void {
      if (!file.saving || this.host.registered(file.relativePath)) this.changed = true;
   }
}
