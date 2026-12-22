import { readdir, realpath, rm, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, extname, join, relative, resolve } from "node:path";
import type { CaptureDetails, Clip, Shareable } from "../shared/types";
import { normalizeApplicationLabel } from "./application-identity";
import type { ClipTrims } from "./clip-trims";
import { fileStamp, missingFile, supportedVideos, withinRoot } from "./collection-files";
import type { CollectionFiles } from "./collection-files";
import type { Metadata, StoredClip } from "./collection-metadata";
import type { ClipPreviews } from "./collection-previews";
import { mapConcurrent } from "./concurrent";
import { errorMessage as message, normal, pathExists, safeRelative } from "./file-ops";
import type { MediaInfo } from "./media";

export type Discovery = { videos: number; byFolder: Record<string, number>; complete: boolean };

const outputTemporary = /^\.acroclip-(merge|trim)-[\da-f-]{36}\.(mp4|mkv|mov|m4v|webm)$/i;
const savingName = /\.(mkv|mp4)\.saving\.(mkv|mp4)$/i;
const listedVideo = (name: string) => supportedVideos.has(extname(name).toLowerCase()) && !name.startsWith(".acroclip-");
const byNewest = (a: Clip, b: Clip) => b.createdAt - a.createdAt || a.relativePath.localeCompare(b.relativePath);
const folderKey = (root: string, path: string) => relative(root, path).replaceAll("\\", "/");

function clipRecord(
   stored: StoredClip,
   files: Pick<Clip, "path" | "relativePath" | "size" | "thumbnail" | "playbackUrl" | "shareables"> &
      Partial<Pick<Clip, "availability" | "originalMissing" | "untrimmed">>,
   info: Pick<MediaInfo, "duration" | "width" | "height" | "frameRate" | "tracks"> | undefined,
   viewsTrackedSince: number | undefined
): Clip {
   return {
      id: stored.id,
      name: stored.name,
      source: normalizeApplicationLabel(stored.application?.name ?? stored.source),
      createdAt: stored.createdAt,
      ...(stored.application ? { applicationId: stored.application.id } : {}),
      duration: info?.duration ?? 0,
      width: info?.width ?? 0,
      height: info?.height ?? 0,
      ...(info?.frameRate ? { frameRate: info.frameRate } : {}),
      tracks: info?.tracks ?? [],
      categories: [...stored.categories],
      ...(stored.mergedFrom ? { mergedFrom: stored.mergedFrom } : {}),
      ...(stored.capture ? { capture: captureDetails(stored.capture) } : {}),
      ...(stored.sharedAt === undefined ? {} : { shared: true }),
      watched: stored.viewedAt !== undefined || (viewsTrackedSince !== undefined && stored.createdAt < viewsTrackedSince),
      ...files,
   };
}

/** Capture details without empty fields, as the clip type wants them. */
function captureDetails({
   mode,
   screen,
   trigger,
}: {
   mode: CaptureDetails["mode"];
   screen?: string | undefined;
   trigger?: CaptureDetails["trigger"] | undefined;
}): CaptureDetails {
   return { mode, ...(screen ? { screen } : {}), ...(trigger ? { trigger } : {}) };
}

/** The clip as collection.json last saw it, shown while the scan checks its file. */
export function cachedClip(
   stored: StoredClip,
   files: CollectionFiles,
   metadata: Metadata,
   previews: ClipPreviews,
   trims: ClipTrims,
   url: (path: string) => string
): Clip | undefined {
   const root = files.root;
   if (stored.previewUnavailable || !safeRelative(stored.relativePath) || !/^[a-f0-9]{64}$/i.test(stored.identity)) return;
   const path = resolve(root, stored.relativePath);
   if (!withinRoot(root, path)) return;
   const shares: Shareable[] = stored.shareables
      .filter((share) => !share.stale && safeRelative(share.relativePath) && withinRoot(root, resolve(root, share.relativePath)))
      .map((share) => ({
         id: share.id,
         path: resolve(root, share.relativePath),
         relativePath: share.relativePath,
         size: share.size,
         targetMB: share.targetMB,
         createdAt: share.createdAt,
      }));
   return clipRecord(
      stored,
      {
         path,
         relativePath: stored.relativePath,
         size: stored.preview?.size ?? 0,
         thumbnail: previews.known(stored.id, stored.identity),
         playbackUrl: url(path),
         shareables: shares,
         availability: "unverified",
         ...trims.record(stored),
      },
      stored.preview?.info,
      metadata.viewsTrackedSince
   );
}

/** A hash of every video's name and stamp, so a poll can tell whether anything changed without a full scan. */
export async function collectionStamp(files: CollectionFiles, metadata: Metadata): Promise<string> {
   const root = files.root;
   if (!root) return "";
   const hash = createHash("sha256");
   const ownedShares = await files.shareablesOwned(metadata.collectionId);
   const registeredPaths = new Set(metadata.clips.map((clip) => normal(resolve(root, clip.relativePath))));
   const fileRecord = async (path: string): Promise<string> => {
      try {
         return JSON.stringify([relative(root, path), fileStamp(await stat(path, { bigint: true }))]);
      } catch (error) {
         if (!missingFile(error)) throw error;
         return JSON.stringify([relative(root, path), "missing"]);
      }
   };
   const walk = async (directory: string): Promise<void> => {
      if (!withinRoot(root, await realpath(directory))) return;
      hash.update(JSON.stringify([relative(root, directory), fileStamp(await stat(directory, { bigint: true }))]));
      const entries = await readdir(directory, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const records = await mapConcurrent(entries, 4, async (entry) => {
         if (!entry.isFile() || !listedVideo(entry.name)) return;
         const path = join(directory, entry.name);
         if (savingName.test(entry.name) && !registeredPaths.has(normal(path))) return;
         return fileRecord(path);
      });
      for (const [index, entry] of entries.entries()) {
         if (entry.isSymbolicLink() || entry.name === ".acroclip") continue;
         const path = join(directory, entry.name);
         if (entry.isDirectory()) {
            if (directory === root && entry.name === "shareables" && ownedShares) continue;
            try {
               await walk(path);
            } catch (error) {
               if (!missingFile(error)) throw error;
               hash.update(JSON.stringify([relative(root, path), "missing"]));
            }
         } else if (records[index]) hash.update(records[index]);
      }
   };
   await walk(root);
   const shares = [...new Set(metadata.clips.flatMap((clip) => clip.shareables.map((share) => share.relativePath)))].sort();
   const records = await mapConcurrent(shares, 4, async (path) => {
      if (!safeRelative(path)) return;
      const full = resolve(root, path);
      return withinRoot(root, full) ? fileRecord(full) : undefined;
   });
   for (const record of records) if (record) hash.update(record);
   return hash.digest("hex");
}

export interface ScanContext {
   files: CollectionFiles;
   metadata: Metadata;
   previews: ClipPreviews;
   trims: ClipTrims;
   /** The clips shown before this scan, kept for files that can't be read right now. */
   prior: readonly Clip[];
   /** The first scan since opening, which shows what it finds as it goes. */
   first: boolean;
   /** Files AcroClip is writing, whose leftovers the scan must not remove. */
   activeOutputs: ReadonlySet<string>;
   /** The source of a recording being registered, before its scan shows it. */
   recordingSource(path: string): string | undefined;
   assumeCapture?: (() => CaptureDetails | undefined) | undefined;
   concurrency(): number;
   url(path: string): string;
   warn(text: string, level?: "log" | "warning" | "error"): void;
   discovered(discovery: Discovery, folders: string[]): void;
   progress(clips: Clip[]): void;
}
export interface ScanResult {
   /** Newest first, with categories from the metadata. */
   clips: Clip[];
   folders: string[];
   /** A file couldn't be read, so the next poll scans again even when nothing changed. */
   retry: boolean;
}

/**
 * Matches every video in the collection to its stored clip, by path and then by identity, and adds new ones.
 * Stored clips whose video is gone stay listed while a shareable of them remains.
 */
export async function scanCollection(context: ScanContext): Promise<ScanResult> {
   const { files: collectionFiles, metadata, previews, trims, prior } = context;
   const root = collectionFiles.root;
   let retry = false;
   const files: string[] = [];
   const folders: string[] = [];
   const ownedShares = await collectionFiles.shareablesOwned(metadata.collectionId);
   const counts: Record<string, number> = {};
   let discoveryPublishedAt = 0;
   const publishDiscovery = (complete: boolean) => {
      if (!context.first) return;
      if (!complete && Date.now() - discoveryPublishedAt < 50) return;
      discoveryPublishedAt = Date.now();
      context.discovered(
         { videos: files.length, byFolder: { ...counts }, complete },
         [...folders].sort((a, b) => a.localeCompare(b))
      );
   };
   // A saving file is only a clip once metadata registered it there and it holds the finished recording.
   const completedSaving = async (path: string): Promise<boolean> => {
      const stored = metadata.clips.find((clip) => safeRelative(clip.relativePath) && normal(resolve(root, clip.relativePath)) === normal(path));
      if (!stored) return false;
      try {
         const completed = await collectionFiles.resolve(stored, true);
         return !!completed && normal(completed) === normal(await realpath(path));
      } catch (error) {
         // The recorder renames its saving file when it finishes, possibly mid-scan.
         if (missingFile(error)) return false;
         throw error;
      }
   };
   const walk = async (directory: string): Promise<void> => {
      const entries = await (async () => {
         try {
            if (!withinRoot(root, await realpath(directory))) return [];
            const children = await readdir(directory, { withFileTypes: true });
            if (directory !== root) folders.push(folderKey(root, directory));
            return children;
         } catch (error) {
            if (directory === root || !missingFile(error)) throw error;
            return [];
         }
      })();
      const directories: string[] = [];
      const key = folderKey(root, directory);
      counts[key] = 0;
      for (const entry of entries) {
         if (entry.isSymbolicLink() || entry.name === ".acroclip") continue;
         const path = join(directory, entry.name);
         if (entry.isFile() && outputTemporary.test(entry.name)) {
            if (!context.activeOutputs.has(normal(path))) await rm(path, { force: true }).catch(() => undefined);
            continue;
         }
         if (entry.isDirectory()) {
            if (directory === root && entry.name === "shareables" && ownedShares) continue;
            directories.push(path);
         } else if (entry.isFile() && listedVideo(entry.name)) {
            if (savingName.test(entry.name) && !(await completedSaving(path))) continue;
            files.push(path);
            counts[key] = (counts[key] ?? 0) + 1;
         }
      }
      publishDiscovery(false);
      for (const child of directories) await walk(child);
   };
   await walk(root);
   publishDiscovery(true);

   const result: Clip[] = [];
   const used = new Set<string>();
   const retainedPaths = new Set<string>();
   const currentRelativePaths = new Set(files.map((file) => relative(root, file)));
   const byPath = new Map<string, StoredClip[]>();
   const byIdentity = new Map<string, StoredClip[]>();
   for (const clip of metadata.clips) {
      byPath.set(clip.relativePath, [...(byPath.get(clip.relativePath) ?? []), clip]);
      byIdentity.set(clip.identity, [...(byIdentity.get(clip.identity) ?? []), clip]);
   }
   await previews.index(true);
   const verifiedShareables = async (stored: StoredClip): Promise<Shareable[]> => {
      const shares: Shareable[] = [];
      for (const share of stored.shareables) {
         if (share.stale) continue;
         const located = await collectionFiles.resolve(share, true);
         if (!located) continue;
         const size = await stat(located).then(
            (info) => info.size,
            (error: unknown) => {
               if (missingFile(error)) return undefined;
               throw error;
            }
         );
         if (size === undefined) continue;
         retainedPaths.add(located);
         share.stamp = collectionFiles.stampOf(located);
         shares.push({ id: share.id, path: located, relativePath: share.relativePath, size, targetMB: share.targetMB, createdAt: share.createdAt });
      }
      return shares;
   };
   let publishedAt = 0;
   const publishProgress = () => {
      if (!context.first || !result.length || Date.now() - publishedAt < 150) return;
      publishedAt = Date.now();
      const ids = new Set(result.map((clip) => clip.id));
      const paths = new Set(result.map((clip) => normal(clip.path)));
      context.progress(previews.withThumbnails([...result, ...prior.filter((clip) => !ids.has(clip.id) && !paths.has(normal(clip.path)))]).sort(byNewest));
   };
   const concurrencyLimit = () => Math.max(1, Math.min(8, context.concurrency()));
   let cursor = 0;
   const readNext = async (worker: number) => {
      while (cursor < files.length) {
         if (worker >= concurrencyLimit()) return;
         const path = files[cursor++]!;
         let matched: { stored: StoredClip; discovered: boolean } | undefined;
         try {
            const actual = await realpath(path);
            if (!withinRoot(root, actual)) continue;
            const fileStat = await stat(actual, { bigint: true });
            const identity = await collectionFiles.identity(actual, fileStat);
            retainedPaths.add(actual);
            const rel = relative(root, actual);
            let stored = byPath.get(rel)?.find((clip) => clip.identity === identity && !used.has(clip.id));
            stored ??= byIdentity.get(identity)?.find((clip) => !used.has(clip.id) && !currentRelativePaths.has(clip.relativePath));
            const discovered = !stored;
            if (!stored) {
               stored = {
                  id: randomUUID(),
                  relativePath: rel,
                  absolutePath: actual,
                  identity,
                  name: basename(actual, extname(actual)),
                  source: "Unknown",
                  createdAt: Number(fileStat.birthtimeMs || fileStat.mtimeMs),
                  categories: [],
                  shareables: [],
               };
               metadata.clips.push(stored);
            }
            used.add(stored.id);
            matched = { stored, discovered };
            const renamedFrom = stored.relativePath !== rel ? basename(stored.relativePath, extname(stored.relativePath)) : undefined;
            if (renamedFrom !== undefined && stored.name === renamedFrom) stored.name = basename(actual, extname(actual));
            stored.relativePath = rel;
            stored.absolutePath = actual;
            const scanned = await collectionFiles.mediaInfo(actual, fileStat, stored.preview);
            const { tag, ...info } = scanned;
            if (discovered && tag) {
               if (tag.source) stored.source = tag.source;
               if (tag.application) stored.application = { id: tag.application.id, ...(tag.application.name ? { name: tag.application.name } : {}) };
               if (tag.savedAt) stored.createdAt = tag.savedAt;
            }
            stored.previewUnavailable = undefined;
            stored.preview = { stamp: fileStamp(fileStat), size: Number(fileStat.size), info };
            await trims.check(stored);
            const recordingSource = context.recordingSource(actual);
            if (recordingSource !== undefined) stored.source = recordingSource;
            // The tag is the record of how a clip was captured, so it wins. AcroClip's own older clips,
            // known by a tag or a source it set, get a one-time guess. A video from elsewhere gets none.
            if (tag?.mode) stored.capture = captureDetails({ ...tag, mode: tag.mode });
            else if (!stored.capture && (tag || stored.source !== "Unknown")) {
               const guess = context.assumeCapture?.();
               if (guess) stored.capture = guess;
            }
            result.push(
               clipRecord(
                  stored,
                  {
                     path: actual,
                     relativePath: rel,
                     size: Number(fileStat.size),
                     thumbnail: previews.want(stored.id, identity, actual, info.duration, stored.createdAt),
                     playbackUrl: context.url(actual),
                     shareables: await verifiedShareables(stored),
                     ...trims.record(stored),
                  },
                  scanned,
                  metadata.viewsTrackedSince
               )
            );
         } catch (error) {
            // A video deleted or renamed since the folder was listed changes the next poll's stamp, and its
            // stored clip is checked with the missing ones below, so it's no reason to warn or retry.
            if (!(await pathExists(path).catch(() => true))) {
               if (matched?.discovered) metadata.clips.splice(metadata.clips.indexOf(matched.stored), 1);
               else if (matched) used.delete(matched.stored.id);
               continue;
            }
            retry = true;
            const previous = prior.find((clip) => normal(clip.path) === normal(path));
            if (previous && !result.some((clip) => clip.id === previous.id)) {
               result.push({ ...previous, availability: "unverified" });
               used.add(previous.id);
            }
            context.warn(`Couldn't read ${basename(path)}. It may be damaged or still being written.`);
            context.warn(`Could not read ${basename(path)}: ${message(error)}`, "log");
         }
         publishProgress();
      }
   };
   await Promise.all(Array.from({ length: concurrencyLimit() }, (_, worker) => readNext(worker)));
   for (const stored of metadata.clips.filter((clip) => !used.has(clip.id))) {
      try {
         const original = await collectionFiles.resolve(stored, true);
         const originalPath = original ?? resolve(root, stored.relativePath);
         if (!safeRelative(stored.relativePath) || !withinRoot(root, originalPath)) continue;
         const shares = await verifiedShareables(stored);
         const available = original ?? shares[0]?.path;
         if (!available) {
            stored.preview = undefined;
            stored.previewUnavailable = true;
            continue;
         }
         const actualStat = await stat(available, { bigint: true });
         const identity = await collectionFiles.identity(available, actualStat);
         const info = await collectionFiles.mediaInfo(available, actualStat);
         retainedPaths.add(available);
         used.add(stored.id);
         result.push(
            clipRecord(
               stored,
               {
                  path: originalPath,
                  relativePath: stored.relativePath,
                  size: original ? Number(actualStat.size) : 0,
                  thumbnail: previews.want(stored.id, identity, available, info.duration, stored.createdAt),
                  playbackUrl: original ? context.url(original) : "",
                  shareables: shares,
                  ...(!original ? { originalMissing: true } : {}),
               },
               info,
               metadata.viewsTrackedSince
            )
         );
      } catch (error) {
         retry = true;
         const previous = prior.find((clip) => clip.id === stored.id);
         if (previous) result.push({ ...previous, availability: "unverified" });
         context.warn(`Could not open retained shareables for ${stored.name}: ${message(error)}`, "log");
      }
   }
   const tags = new Map(metadata.clips.map((stored) => [stored.id, stored.categories]));
   for (const clip of result) clip.categories = [...(tags.get(clip.id) ?? clip.categories)];
   previews.keep(new Set(result.map((clip) => clip.id)));
   collectionFiles.retain(retainedPaths);
   return { clips: previews.withThumbnails(result).sort(byNewest), folders: folders.sort((a, b) => a.localeCompare(b)), retry };
}
