import type { BigIntStats } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { probe } from "./media";
import type { MediaInfo } from "./media";
import { fileIdentity, inFolder, missingFile, safeRelative, withinRoot } from "./file-ops";
import type { Metadata, StoredFile, StoredPreview } from "./collection-metadata";
import { libraryMessages } from "./library-messages";

export const supportedVideos = new Set([
   ".mp4",
   ".mkv",
   ".mov",
   ".webm",
   ".avi",
   ".m4v",
   ".ts",
   ".flv",
   ".m2ts",
   ".mts",
   ".3gp",
   ".mpg",
   ".mpeg",
   ".wmv",
   ".ogv",
]);
export const fileStamp = (value: BigIntStats) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}:${value.birthtimeNs}`;

export interface FoundFile {
   path: string;
   stamp: string;
   size: number;
}

/** The open collection folder: where its files are, which file is which, and what they contain. */
export class CollectionFiles {
   root = "";
   private identities = new Map<string, { stamp: string; identity: string }>();
   private media = new Map<string, { stamp: string; info: MediaInfo }>();
   private readonly warn: (text: string) => void;
   constructor(warn: (text: string) => void) {
      this.warn = warn;
   }

   /** Switches to `root`, trusting the identities `metadata` recorded for files that still have the same stamp. */
   reset(root: string, metadata: Metadata): void {
      this.root = root;
      this.identities.clear();
      this.media.clear();
      for (const clip of metadata.clips)
         for (const [file, stamp] of [[clip, clip.preview?.stamp], ...clip.shareables.map((share) => [share, share.stamp] as const)] as const)
            if (stamp && safeRelative(file.relativePath)) this.identities.set(inFolder(root, file.relativePath), { stamp, identity: file.identity });
   }
   /** Forgets cached identities and media of files a scan no longer saw. */
   retain(paths: ReadonlySet<string>): void {
      for (const path of this.identities.keys()) if (!paths.has(path)) this.identities.delete(path);
      for (const path of this.media.keys()) if (!paths.has(path)) this.media.delete(path);
   }
   stampOf(path: string): string | undefined {
      return this.identities.get(path)?.stamp;
   }
   /** Trusts that the file at this stamp has the identity it was stored with. */
   trust(path: string, stamp: string, identity: string): void {
      if (this.stampOf(path) !== stamp) this.identities.set(path, { stamp, identity });
   }
   /** The identity, if this stamp was hashed before. */
   knownIdentity(path: string, stamp: string): string | undefined {
      const known = this.identities.get(path);
      return known?.stamp === stamp ? known.identity : undefined;
   }

   /** Creates `path` inside the collection, refusing links that lead out of it. */
   async safeDirectory(path: string): Promise<void> {
      const root = this.root;
      if (!withinRoot(root, path)) throw new Error(libraryMessages.outside);
      let existing = path;
      while (true) {
         try {
            const actual = await realpath(existing);
            if (!withinRoot(root, actual)) throw new Error(libraryMessages.outside);
            break;
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            if (existing === root) throw new Error(libraryMessages.missing, { cause: error });
            const parent = dirname(existing);
            if (parent === existing) throw error;
            existing = parent;
         }
      }
      await mkdir(path, { recursive: true });
      if (!withinRoot(root, await realpath(path))) throw new Error(libraryMessages.outside);
   }

   /**
    * Finds a stored file by its relative path, then by its last absolute path, and only accepts it with the same identity.
    * A scan caches identities by stamp and fails on errors other than a missing file, so it retries instead of losing the clip.
    */
   async resolve(file: StoredFile, scanning = false): Promise<string | undefined> {
      const root = this.root;
      const identity = (path: string) => (scanning ? this.identity(path) : fileIdentity(path));
      if (safeRelative(file.relativePath)) {
         try {
            const actual = await realpath(resolve(root, file.relativePath));
            if (withinRoot(root, actual) && (await identity(actual)) === file.identity) return actual;
         } catch (error) {
            if (scanning && !missingFile(error)) throw error;
         }
      }
      try {
         const actual = await realpath(file.absolutePath);
         if ((await identity(actual)) !== file.identity) return undefined;
         if (!withinRoot(root, actual)) {
            this.warn("A clip's video is outside this collection. Move it back into the collection folder to use it here.");
            return undefined;
         }
         file.relativePath = relative(root, actual);
         file.absolutePath = actual;
         return actual;
      } catch (error) {
         if (scanning && !missingFile(error)) throw error;
         return undefined;
      }
   }

   async look(path: string): Promise<FoundFile | undefined> {
      try {
         const info = await stat(path, { bigint: true });
         return { path, stamp: fileStamp(info), size: Number(info.size) };
      } catch (error) {
         if (missingFile(error)) return undefined;
         throw error;
      }
   }
   /** The file's identity, hashed again only when its stamp changed. */
   async identity(path: string, stamp?: string): Promise<string> {
      const key = stamp ?? fileStamp(await stat(path, { bigint: true }));
      const known = this.knownIdentity(path, key);
      if (known !== undefined) return known;
      const identity = await fileIdentity(path);
      // A changing file must not retain an identity under its earlier stamp.
      if (fileStamp(await stat(path, { bigint: true })) === key) this.identities.set(path, { stamp: key, identity });
      else this.identities.delete(path);
      return identity;
   }

   /** What a file at this stamp holds, if a scan already looked. */
   knownInfo(actual: string, stamp: string, preview?: StoredPreview): MediaInfo | undefined {
      const cached = this.media.get(actual);
      if (cached?.stamp === stamp) return cached.info;
      if (preview?.stamp !== stamp) return undefined;
      this.media.set(actual, { stamp, info: preview.info });
      return preview.info;
   }
   /** Probes the file unless the stored preview or the cache already describe it at this stamp. */
   async mediaInfo(actual: string, stamp: string, preview?: StoredPreview): Promise<MediaInfo> {
      const info = this.knownInfo(actual, stamp, preview) ?? (await probe(actual));
      this.media.set(actual, { stamp, info });
      return info;
   }
   /** The scanned media info, if the file hasn't changed since. */
   async scannedInfo(actual: string): Promise<MediaInfo | undefined> {
      const cached = this.media.get(actual);
      return cached && cached.stamp === fileStamp(await stat(actual, { bigint: true })) ? cached.info : undefined;
   }

   /** Whether the root `shareables` folder is the one AcroClip made for this collection. */
   async shareablesOwned(collectionId: string): Promise<boolean> {
      try {
         const marker: unknown = JSON.parse(await readFile(join(this.root, "shareables", ".acroclip-owner.json"), "utf8"));
         return typeof marker === "object" && marker !== null && "collectionId" in marker && marker.collectionId === collectionId;
      } catch {
         return false;
      }
   }
}
