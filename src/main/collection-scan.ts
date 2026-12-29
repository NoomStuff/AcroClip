import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { CaptureDetails, Clip, Shareable } from "../shared/types";
import { normalizeApplicationLabel } from "../shared/application-label";
import { coverAt, cutRecord, releaseUntrimmed } from "./clip-trims";
import type { ClipTrims } from "./clip-trims";
import type { CollectionFiles, FoundFile } from "./collection-files";
import type { Metadata, StoredClip } from "./collection-metadata";
import type { ClipPreviews } from "./collection-previews";
import type { CollectionTree, TreeFile } from "./collection-tree";
import { inFolder, normal, pathExists, safeRelative, withinRoot } from "./file-ops";
import { UnreadableMedia } from "./media";
import type { MediaInfo } from "./media";
import { gameNames, medalClip } from "./medal-clips";
import { sameValue } from "./same-value";
import { errorText } from "./error-message";

export type Discovery = { videos: number; byFolder: Record<string, number> };

const clipFields = Object.keys({
   availability: 0,
   id: 0,
   path: 0,
   relativePath: 0,
   name: 0,
   source: 0,
   applicationId: 0,
   size: 0,
   duration: 0,
   width: 0,
   height: 0,
   frameRate: 0,
   createdAt: 0,
   thumbnail: 0,
   playbackUrl: 0,
   tracks: 0,
   categories: 0,
   shareables: 0,
   mergedFrom: 0,
   watched: 0,
   shared: 0,
   capture: 0,
   untrimmed: 0,
   cover: 0,
   notes: 0,
   originalMissing: 0,
} satisfies Record<keyof Clip, 0>) as Array<keyof Clip>;
const sameClip = (a: Clip, b: Clip) => clipFields.every((field) => sameValue(a[field], b[field]));
const byNewest = (a: Clip, b: Clip) => b.createdAt - a.createdAt || a.relativePath.localeCompare(b.relativePath);

function clipRecord(
   stored: StoredClip,
   files: Pick<Clip, "path" | "relativePath" | "size" | "thumbnail" | "playbackUrl" | "shareables"> &
      Partial<Pick<Clip, "availability" | "originalMissing" | "untrimmed">>,
   info: Pick<MediaInfo, "duration" | "width" | "height" | "frameRate" | "tracks"> | undefined,
   viewsTrackedSince: number | undefined
): Clip {
   const cover = coverAt(stored);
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
      ...(cover === undefined ? {} : { cover }),
      ...(stored.notes ? { notes: stored.notes } : {}),
      ...(stored.capture ? { capture: captureDetails(stored.capture) } : {}),
      ...(stored.sharedAt === undefined ? {} : { shared: true }),
      watched: stored.watchedAt !== undefined || (viewsTrackedSince !== undefined && stored.createdAt < viewsTrackedSince),
      ...files,
   };
}

/** Capture details without empty fields, as the clip type wants them. */
function captureDetails({
   mode,
   screen,
   trigger,
   session,
}: {
   mode: CaptureDetails["mode"];
   screen?: string | undefined;
   trigger?: CaptureDetails["trigger"] | undefined;
   session?: number | undefined;
}): CaptureDetails {
   return { mode, ...(screen ? { screen } : {}), ...(trigger ? { trigger } : {}), ...(session === undefined ? {} : { session }) };
}

/** A file that changed this recently may still be on its way in, so failing to read it says nothing yet. */
const stillWriting = 60_000;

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
   const path = inFolder(root, stored.relativePath);
   const shares: Shareable[] = stored.shareables
      .filter((share) => !share.stale && safeRelative(share.relativePath))
      .map((share) => ({
         id: share.id,
         path: inFolder(root, share.relativePath),
         relativePath: share.relativePath,
         size: share.size,
         targetMB: share.targetMB,
         ...(share.part ? { part: share.part } : {}),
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
         availability: stored.unreadable ? "unreadable" : "unverified",
         ...trims.record(stored),
      },
      stored.preview?.info,
      metadata.viewsTrackedSince
   );
}

/** What a recording being registered is already known to come from. */
export interface KnownRecording {
   source: string;
   application?: StoredClip["application"];
}

interface ScanContext {
   files: CollectionFiles;
   tree: CollectionTree;
   metadata: Metadata;
   previews: ClipPreviews;
   trims: ClipTrims;
   /** The clips shown before this scan. Unchanged ones keep their object, and ones that can't be read right now stay listed. */
   prior: Clip[];
   /** The first scan since opening, which shows what it finds as it goes. */
   first: boolean;
   /** Looks again for everything, also clips and thumbnails that were gone last time. */
   full: boolean;
   recording(path: string): KnownRecording | undefined;
   assumeCapture?: (() => CaptureDetails | undefined) | undefined;
   concurrency(): number;
   url(path: string): string;
   warn(text: string, level?: "log" | "warning" | "error"): void;
   discovered(discovery: Discovery, folders: string[]): void;
   /** New or changed files have to be read, which can take a while. */
   working(): void;
   progress(clips: Clip[]): void;
}
interface ScanResult {
   /** Newest first, with categories from the metadata. The prior array itself when nothing changed. */
   clips: Clip[];
   folders: string[];
   /** A file couldn't be read, so the next poll scans again even when nothing changed. */
   retry: boolean;
}

function indexBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
   const index = new Map<string, T[]>();
   for (const item of items) {
      const known = index.get(key(item));
      if (known) known.push(item);
      else index.set(key(item), [item]);
   }
   return index;
}

/**
 * The clip a new video was cut from in another app. AcroClip's tag names the recording when the app kept it.
 * Without one, the video has to be where the clip is, under its name or its name plus a suffix, like "Clip (Trim)" or "Clip (2)".
 */
function cutOrigin(relativePath: string, { tag, ...info }: MediaInfo, known: readonly StoredClip[]): StoredClip | undefined {
   // Containers round durations differently, so a full-length export can come out a few frames longer.
   const fits = (clip: StoredClip) => !!clip.preview && info.duration <= clip.preview.info.duration + 0.1;
   if (tag?.savedAt) return known.find((clip) => clip.createdAt === tag.savedAt && fits(clip));
   const suffix = / \([^()]+\)$/;
   const stem = (path: string) => join(dirname(path), basename(path, extname(path)));
   const sameSize = (clip: StoredClip) => clip.preview?.info.width === info.width && clip.preview.info.height === info.height;
   for (let name = stem(relativePath); ; name = name.replace(suffix, "")) {
      const origin = known.find((clip) => stem(clip.relativePath) === name && fits(clip) && sameSize(clip));
      if (origin || !suffix.test(name)) return origin;
   }
}

/**
 * Matches every video in the tree to its stored clip, by path and then by identity, and adds new ones.
 * Stored clips whose video is gone stay listed while a shareable of them remains.
 * Files that look the same as last time are matched without touching the disk.
 */
export async function scanCollection(context: ScanContext): Promise<ScanResult> {
   const { files: collectionFiles, tree, metadata, previews, trims } = context;
   const root = collectionFiles.root;
   let retry = false;
   const listing = tree.list();
   const folders = listing.folders.sort((a, b) => a.localeCompare(b));
   const known = [...metadata.clips];
   const byPath = indexBy(known, (clip) => clip.relativePath);
   const byIdentity = indexBy(known, (clip) => clip.identity);
   const priorById = new Map(context.prior.map((clip) => [clip.id, clip]));
   // A saving file is only a clip once metadata registered it there and it holds the finished recording.
   const completedSaving = async (file: TreeFile): Promise<boolean> => {
      const stored = byPath.get(file.relativePath)?.[0];
      return !!stored && (await collectionFiles.identity(file.path, file.stamp).catch(() => undefined)) === stored.identity;
   };
   const files: TreeFile[] = [];
   for (const file of listing.files) if (!file.saving || (await completedSaving(file))) files.push(file);
   if (context.first) {
      const byFolder: Record<string, number> = { "": 0 };
      for (const folder of folders) byFolder[folder] = 0;
      for (const file of files) {
         const folder = file.relativePath.slice(0, -basename(file.relativePath).length - 1).replaceAll("\\", "/");
         byFolder[folder] = (byFolder[folder] ?? 0) + 1;
      }
      context.discovered({ videos: files.length, byFolder }, folders);
   }

   const result: Clip[] = [];
   const used = new Set<string>();
   const dropped = new Set<StoredClip>();
   const retainedPaths = new Set<string>();
   const filesByPath = new Map(files.map((file) => [file.relativePath, file]));
   /** Whether the clip's own path is empty or holds another video, so an identical file elsewhere is the clip and not a copy. */
   const leftItsPath = async (clip: StoredClip): Promise<boolean> => {
      const there = filesByPath.get(clip.relativePath);
      return !there || (await collectionFiles.identity(there.path, there.stamp).catch(() => clip.identity)) !== clip.identity;
   };
   const untrimmedKept = await trims.kept();
   if (context.full) await previews.index(true);
   const show = (clip: Clip) => {
      const before = priorById.get(clip.id);
      result.push(before && sameClip(before, clip) ? before : clip);
   };
   const knownShareable = (share: StoredClip["shareables"][number]): FoundFile | undefined => {
      const file = safeRelative(share.relativePath) ? tree.file(share.relativePath) : undefined;
      return file && collectionFiles.knownIdentity(file.path, file.stamp) === share.identity ? file : undefined;
   };
   const findShareable = async (share: StoredClip["shareables"][number]): Promise<FoundFile | undefined> => {
      const located = await collectionFiles.resolve(share, true);
      return located === undefined ? undefined : collectionFiles.look(located);
   };
   const verifiedShareables = async (stored: StoredClip): Promise<Shareable[]> => {
      const shares: Shareable[] = [];
      for (const share of stored.shareables) {
         if (share.stale) continue;
         const file = knownShareable(share) ?? (await findShareable(share));
         if (!file) continue;
         retainedPaths.add(file.path);
         share.stamp = collectionFiles.stampOf(file.path);
         shares.push({
            id: share.id,
            path: file.path,
            relativePath: share.relativePath,
            size: file.size,
            targetMB: share.targetMB,
            ...(share.part ? { part: share.part } : {}),
            createdAt: share.createdAt,
         });
      }
      return shares;
   };
   let games: Map<string, string> | undefined;
   const knownGames = () =>
      (games ??= gameNames([basename(root), ...folders.map((folder) => basename(folder)), ...known.flatMap((clip) => clip.application?.name ?? [])]));
   let publishedAt = 0;
   const publishProgress = () => {
      if (!context.first || !result.length || Date.now() - publishedAt < 150) return;
      publishedAt = Date.now();
      const ids = new Set(result.map((clip) => clip.id));
      const paths = new Set(result.map((clip) => normal(clip.path)));
      context.progress(
         previews.withThumbnails([...result, ...context.prior.filter((clip) => !ids.has(clip.id) && !paths.has(normal(clip.path)))]).sort(byNewest)
      );
   };
   // Earlier versions dated a copied video by its copy.
   const correctDate = (file: TreeFile, stored: StoredClip) => {
      if (stored.createdAt === file.copiedAt) stored.createdAt = file.createdAt;
   };
   /** Shows `file` as the clip `stored`, once what's in the file is known. */
   const accept = (file: TreeFile, stored: StoredClip, identity: string, scanned: MediaInfo, discovered: boolean, shareables: Shareable[]) => {
      const { tag, ...info } = scanned;
      correctDate(file, stored);
      if (discovered && tag) {
         if (tag.source) stored.source = tag.source;
         if (tag.application) stored.application = { id: tag.application.id, ...(tag.application.name ? { name: tag.application.name } : {}) };
         if (tag.savedAt) stored.createdAt = tag.savedAt;
      }
      const recording = context.recording(file.path);
      const origin = discovered && !recording ? cutOrigin(file.relativePath, scanned, known) : undefined;
      if (origin) Object.assign(stored, cutRecord(origin));
      stored.previewUnavailable = undefined;
      stored.unreadable = undefined;
      if (stored.preview?.stamp !== file.stamp) stored.preview = { stamp: file.stamp, size: file.size, info };
      if (stored.untrimmed && !untrimmedKept(stored.untrimmed.file)) releaseUntrimmed(stored);
      if (recording) Object.assign(stored, recording);
      if (stored.source === "Unknown" && !stored.application) Object.assign(stored, medalClip(basename(file.path), knownGames));
      // The tag is the record of how a clip was captured, so it wins. AcroClip's own older clips,
      // known by a tag or a source it set, get a one-time guess. A video from elsewhere gets none.
      if (tag?.mode) stored.capture = captureDetails({ ...tag, mode: tag.mode });
      else if (!stored.capture && !stored.recorder && (tag || stored.source !== "Unknown")) {
         const guess = context.assumeCapture?.();
         if (guess) stored.capture = guess;
      }
      show(
         clipRecord(
            stored,
            {
               path: file.path,
               relativePath: file.relativePath,
               size: file.size,
               thumbnail: previews.want(stored.id, identity, file.path, info.duration, stored.createdAt),
               playbackUrl: context.url(file.path),
               shareables,
               ...trims.record(stored),
            },
            scanned,
            metadata.viewsTrackedSince
         )
      );
   };
   const showUnreadable = (file: TreeFile, stored: StoredClip, shareables: Shareable[]) => {
      used.add(stored.id);
      retainedPaths.add(file.path);
      stored.unreadable = file.stamp;
      stored.preview = undefined;
      correctDate(file, stored);
      const { path, relativePath, size } = file;
      show(
         clipRecord(
            stored,
            { path, relativePath, size, thumbnail: "", playbackUrl: context.url(path), shareables, availability: "unreadable", ...trims.record(stored) },
            undefined,
            metadata.viewsTrackedSince
         )
      );
   };
   const unread: TreeFile[] = [];
   for (const file of files) {
      const unreadable = context.first ? undefined : byPath.get(file.relativePath)?.find((clip) => clip.unreadable === file.stamp && !used.has(clip.id));
      if (unreadable) {
         showUnreadable(file, unreadable, await verifiedShareables(unreadable).catch(() => []));
         continue;
      }
      const identity = collectionFiles.knownIdentity(file.path, file.stamp);
      const stored = byPath
         .get(file.relativePath)
         ?.find((clip) => !used.has(clip.id) && (identity === undefined ? clip.preview?.stamp === file.stamp : clip.identity === identity));
      const info = stored && collectionFiles.knownInfo(file.path, file.stamp, stored.preview);
      if (!stored || !info || file.error !== undefined) {
         unread.push(file);
         continue;
      }
      const shareables = stored.shareables.length ? await verifiedShareables(stored).catch(() => undefined) : [];
      if (!shareables) {
         unread.push(file);
         continue;
      }
      used.add(stored.id);
      retainedPaths.add(file.path);
      stored.absolutePath = file.path;
      collectionFiles.trust(file.path, file.stamp, stored.identity);
      accept(file, stored, stored.identity, info, false, shareables);
   }
   publishProgress();
   if (unread.length) context.working();
   const read = async (file: TreeFile) => {
      const { path, relativePath } = file;
      let matched: { stored: StoredClip; discovered: boolean } | undefined;
      try {
         if (file.error !== undefined) throw file.error;
         const identity = await collectionFiles.identity(path, file.stamp);
         retainedPaths.add(path);
         const name = basename(path, extname(path));
         let stored = byPath.get(relativePath)?.find((clip) => clip.identity === identity && !used.has(clip.id));
         if (!stored)
            for (const clip of byIdentity.get(identity) ?? [])
               if (!used.has(clip.id) && (await leftItsPath(clip)) && !used.has(clip.id)) {
                  stored = clip;
                  break;
               }
         const discovered = !stored;
         if (!stored) {
            stored = {
               id: randomUUID(),
               relativePath,
               absolutePath: path,
               identity,
               name,
               source: "Unknown",
               createdAt: file.createdAt,
               categories: [],
               shareables: [],
            };
            metadata.clips.push(stored);
         }
         used.add(stored.id);
         matched = { stored, discovered };
         if (stored.relativePath !== relativePath && stored.name === basename(stored.relativePath, extname(stored.relativePath))) stored.name = name;
         stored.relativePath = relativePath;
         stored.absolutePath = path;
         const info = await collectionFiles.mediaInfo(path, file.stamp, stored.preview);
         accept(file, stored, identity, info, discovered, await verifiedShareables(stored));
      } catch (error) {
         // A video deleted or renamed since the folder was listed changes the next poll's stamp, and its
         // stored clip is checked with the missing ones below, so it's no reason to warn or retry.
         if (!(await pathExists(path).catch(() => true))) {
            if (matched?.discovered) dropped.add(matched.stored);
            else if (matched) used.delete(matched.stored.id);
            return;
         }
         if (matched && error instanceof UnreadableMedia && Date.now() - file.changedAt > stillWriting) {
            const { stored } = matched;
            if (stored.unreadable !== file.stamp) context.warn(`Could not read ${basename(path)}: ${errorText(error)}`, "log");
            showUnreadable(file, stored, await verifiedShareables(stored).catch(() => []));
            publishProgress();
            return;
         }
         retry = true;
         const previous = context.prior.find((clip) => normal(clip.path) === normal(path));
         if (previous && !result.some((clip) => clip.id === previous.id)) {
            result.push({ ...previous, availability: "unverified" });
            used.add(previous.id);
         }
         context.warn(`Couldn't read ${basename(path)}. It may be damaged or still being written.`);
         context.warn(`Could not read ${basename(path)}: ${errorText(error)}`, "log");
      }
      publishProgress();
   };
   const limit = () => Math.max(1, Math.min(8, context.concurrency()));
   let cursor = 0;
   const reading = new Set<Promise<void>>();
   // The limit can change midway, as capture starts or stops.
   while (cursor < unread.length || reading.size) {
      while (cursor < unread.length && reading.size < limit()) {
         const work = read(unread[cursor++]!).finally(() => reading.delete(work));
         reading.add(work);
      }
      await Promise.race(reading);
   }
   if (dropped.size) metadata.clips = metadata.clips.filter((stored) => !dropped.has(stored));
   for (const stored of metadata.clips) {
      if (used.has(stored.id) || (!context.full && stored.previewUnavailable && !stored.shareables.length)) continue;
      try {
         const original = await collectionFiles.resolve(stored, true);
         const originalPath = original ?? resolve(root, stored.relativePath);
         if (!safeRelative(stored.relativePath) || !withinRoot(root, originalPath)) continue;
         const shares = await verifiedShareables(stored);
         const available = original ?? shares[0]?.path;
         const file = available === undefined ? undefined : await collectionFiles.look(available);
         if (!file) {
            stored.preview = undefined;
            stored.previewUnavailable = true;
            continue;
         }
         const identity = await collectionFiles.identity(file.path, file.stamp);
         const info = await collectionFiles.mediaInfo(file.path, file.stamp);
         retainedPaths.add(file.path);
         used.add(stored.id);
         show(
            clipRecord(
               stored,
               {
                  path: originalPath,
                  relativePath: stored.relativePath,
                  size: original ? file.size : 0,
                  thumbnail: previews.want(stored.id, identity, file.path, info.duration, stored.createdAt),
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
         const previous = priorById.get(stored.id);
         if (previous) result.push({ ...previous, availability: "unverified" });
         context.warn(`Could not open retained shareables for ${stored.name}: ${errorText(error)}`, "log");
      }
   }
   previews.keep(new Set(result.map((clip) => clip.id)));
   collectionFiles.retain(retainedPaths);
   const clips = previews.withThumbnails(result).sort(byNewest);
   const same = clips.length === context.prior.length && clips.every((clip, index) => clip === context.prior[index]);
   return { clips: same ? context.prior : clips, folders, retry };
}

/** The same clips with the tags and notes metadata holds now, or a new object for each clip where they changed. */
export function annotate(clips: Clip[], metadata: Metadata): Clip[] {
   const byId = new Map(metadata.clips.map((stored) => [stored.id, stored]));
   const next = clips.map((clip) => {
      const stored = byId.get(clip.id);
      if (!stored || (sameValue(stored.categories, clip.categories) && stored.notes === clip.notes)) return clip;
      const changed: Clip = { ...clip, categories: [...stored.categories] };
      if (stored.notes) changed.notes = stored.notes;
      else delete changed.notes;
      return changed;
   });
   return next.some((clip, index) => clip !== clips[index]) ? next : clips;
}
