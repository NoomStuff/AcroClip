import { constants, existsSync } from "node:fs";
import { defaultTagColor } from "../shared/palette";
import { spawn } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { storeApplicationArtwork, readApplicationArtwork } from "./application-icons";
import type { ApplicationArtwork, CaptureDetails } from "../shared/types";
import { saveTriggers } from "../shared/stats";
import type { Category, Clip, FolderContents, Job, Shareable, TrimResult } from "../shared/types";
import { collectionFolder, folderContents, folderName } from "./collection-folders";
import { normalizeApplicationLabel } from "./application-identity";
import { safeFileStem } from "../shared/filename";
import { createKeyframeStrip, createThumbnail, encodeShareable, keyframeStripColumns, keyframeStripFrames, loudnessEnvelope, probe } from "./media";
import { LoudnessCache } from "./loudness-cache";
import type { MediaInfo } from "./media";
import { PlaybackCache } from "./playback";
import { mapConcurrent } from "./concurrent";
import { mergeClips } from "./clip-merge";
import type { MergeResult } from "./clip-merge";
import { packetsAround, planTrim, probeTrimSource, writeTrim } from "./trim";

const categorySchema = z.object({ id: z.string(), name: z.string(), color: z.string(), icon: z.string().max(80).optional() });
export type KeyframeStrip = { url: string; frames: number; columns: number };
type StripJob = {
   order: number;
   started: boolean;
   promise: Promise<KeyframeStrip | null>;
   run: () => Promise<KeyframeStrip | null>;
   settle: (result: Promise<KeyframeStrip | null>) => void;
};
// Windows hides the metadata folder, since tidying would otherwise delete the tags in it.
function hideFolder(path: string): void {
   if (process.platform !== "win32") return;
   spawn("attrib", ["+h", path], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
}
const thumbnailName = (identity: string) => `${identity}.content-frame-v2.jpg`;
const legacyThumbnailNames = (identity: string) => [`${identity}.last-keyframe-v1.jpg`, `${identity}.jpg`];
const genericSources = new Set(["desktop", "unknown", "game", "clip"]);
const fileSchema = z.object({ relativePath: z.string(), absolutePath: z.string(), identity: z.string() });
const shareSchema = fileSchema.extend({
   id: z.string(),
   size: z.number().nonnegative(),
   targetMB: z.number().positive(),
   createdAt: z.number(),
   stamp: z.string().optional(),
   automatic: z.boolean().optional(),
   usedAt: z.number().optional(),
   // Still the previous trim's footage while a trim brings it up to date. Hidden until then.
   stale: z.boolean().optional(),
});
const untrimmedName = z.string().regex(/^(?!\.\.?$)[^\\/]+$/);
const untrimmedSchema = z.object({
   file: untrimmedName,
   identity: z.string(),
   duration: z.number().positive(),
   start: z.number().nonnegative(),
   end: z.number().positive(),
   trimmedAt: z.number(),
});
type Untrimmed = z.infer<typeof untrimmedSchema>;
// Written before a trim swaps files, so a crash midway can be finished or undone on the next open.
const swapSchema = z.object({
   clipId: z.string(),
   clip: z.string(),
   staged: z.string(),
   createdUntrimmed: untrimmedName.optional(),
   releasedUntrimmed: untrimmedName.optional(),
   after: untrimmedSchema.optional(),
   staleShareables: z.array(z.string()),
});
type Swap = z.infer<typeof swapSchema>;
const previewSchema = z.object({
   stamp: z.string(),
   size: z.number().nonnegative(),
   info: z.object({
      duration: z.number().nonnegative(),
      width: z.number().nonnegative(),
      height: z.number().nonnegative(),
      frameRate: z.number().positive(),
      videoCodec: z.string(),
      tracks: z.array(z.object({ index: z.number(), title: z.string(), codec: z.string() })),
   }),
});
const clipSchema = fileSchema.extend({
   preview: previewSchema.optional().catch(undefined),
   previewUnavailable: z.boolean().optional(),
   application: z.object({ id: z.string().max(512), name: z.string().max(256).optional(), iconFile: z.string().max(4096).optional() }).optional(),
   id: z.string(),
   name: z.string(),
   source: z.string(),
   createdAt: z.number(),
   categories: z.array(z.string()),
   shareables: z.array(shareSchema),
   viewedAt: z.number().optional(),
   editedAt: z.number().optional(),
   sharedAt: z.number().optional(),
   mergedFrom: z.number().int().min(2).optional(),
   untrimmed: untrimmedSchema.optional().catch(undefined),
   // A copy of the capture details in the file's tag, which wins whenever the file has them.
   capture: z
      .object({ mode: z.enum(["screen", "app", "auto"]), screen: z.string().max(256).optional(), trigger: z.enum(saveTriggers).optional() })
      .optional()
      .catch(undefined),
});
const metadataSchema = z
   .object({
      version: z.literal(1),
      collectionId: z.string(),
      categories: z.array(categorySchema),
      clips: z.array(clipSchema),
      viewsTrackedSince: z.number().optional(),
      applicationFolders: z.record(z.string().max(512), z.string().max(255)).optional(),
      swaps: z.array(swapSchema).optional(),
   })
   .superRefine((metadata, context) => {
      const unique = (ids: string[], path: (string | number)[]) => {
         if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", path, message: "Collection action identities must be unique." });
      };
      unique(
         metadata.clips.map((clip) => clip.id),
         ["clips"]
      );
      unique(
         metadata.categories.map((category) => category.id),
         ["categories"]
      );
      for (const [index, clip] of metadata.clips.entries())
         unique(
            clip.shareables.map((share) => share.id),
            ["clips", index, "shareables"]
         );
   });
type Metadata = z.infer<typeof metadataSchema>;
type StoredClip = Metadata["clips"][number];
type StoredFile = z.infer<typeof fileSchema>;
type ThumbnailIndex = { directory: string; files: Set<string> } | undefined;
type ThumbnailJob = { identity: string; source: string; duration: number; order: number };
const supported = new Set([".mp4", ".mkv", ".mov", ".webm", ".avi", ".m4v", ".ts", ".flv", ".m2ts", ".mts", ".3gp", ".mpg", ".mpeg", ".wmv", ".ogv"]);
const normal = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
export function withinRoot(root: string, path: string): boolean {
   const rel = relative(normal(resolve(root)), normal(resolve(path)));
   return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
const safeRelative = (path: string) => !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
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

export type MergeOutcome = { merged: true; duration: number; size: number; previousKept: boolean } | { merged: false; reason: string };
const outputTemporary = /^\.acroclip-(merge|trim)-[\da-f-]{36}\.(mp4|mkv|mov|m4v|webm)$/i;
const fileStamp = (value: BigIntStats) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}:${value.birthtimeNs}`;

async function publishWithoutOverwrite(source: string, destination: string): Promise<void> {
   try {
      await link(source, destination);
   } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENOTSUP", "ENOSYS", "EPERM", "EXDEV"].includes(code ?? "")) throw error;
      // Removable drives may lack hard links, so the exclusive copy still protects existing files.
      await copyFile(source, destination, constants.COPYFILE_EXCL);
   }
}

type TrimRange = { start: number; end: number };
const pathExists = (path: string) =>
   lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
         if (["ENOENT", "ENOTDIR"].includes(error.code ?? "")) return false;
         throw error;
      }
   );
/** A hard link keeps the clip in place until its trim replaces it. Drives without links get a move instead. */
async function keepOriginal(path: string, destination: string): Promise<void> {
   try {
      await link(path, destination);
   } catch (error) {
      if (!["ENOTSUP", "ENOSYS", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await rename(path, destination);
   }
}
/** Windows refuses to replace a file another program briefly holds open, so a busy file gets a few more tries. */
async function replaceFile(source: string, destination: string): Promise<void> {
   for (let attempt = 0; ; attempt++) {
      try {
         await rename(source, destination);
         return;
      } catch (error) {
         if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
         await new Promise((resolve) => setTimeout(resolve, 250));
      }
   }
}

/** Sampled identity is for recovery, not security or duplicate deletion. */
export async function fileIdentity(path: string): Promise<string> {
   const handle = await open(path, "r");
   try {
      const size = (await handle.stat()).size;
      const hash = createHash("sha256").update(String(size));
      for (const position of new Set([0, Math.max(0, size - 65536)])) {
         const buffer = Buffer.alloc(Math.min(size, 65536));
         const result = await handle.read(buffer, 0, buffer.length, position);
         hash.update(buffer.subarray(0, result.bytesRead));
      }
      return hash.digest("hex");
   } finally {
      await handle.close();
   }
}

export interface CollectionOptions {
   applications?: () => ApplicationArtwork[];
   beforeFolderChange?: () => void;
   onChange?: () => void;
   onJob?: (job: Job) => void;
   onWarning?: (message: string, level: "log" | "warning" | "error") => void;
   mediaUrl?: (path: string) => string;
   scanConcurrency?: () => number;
   thumbnailConcurrency?: () => number;
   shareableThreads?: () => number;
   backgroundStrips?: boolean;
   /** The capture setup now, stored once as a guess on AcroClip's own clips that predate capture details. */
   assumeCapture?: () => CaptureDetails | undefined;
}
export class CollectionService {
   root = "";
   phase: "loading" | "refreshing" | "ready" | "error" = "loading";
   scanError = "";
   discovery: { videos: number; byFolder: Record<string, number>; complete: boolean } | undefined;
   private scanned = false;
   private opening = false;
   private readonly playbackCache = new PlaybackCache();
   private playbackLifetime = new AbortController();
   private artworkCache = new Map<string, string>();
   clips: Clip[] = [];
   folders: string[] = [];
   applicationIcons: Record<string, string> = {};
   jobs: Job[] = [];
   warnings: string[] = [];
   private options: CollectionOptions;
   private metadata: Metadata = { version: 1, collectionId: randomUUID(), categories: [], clips: [] };
   private controllers = new Map<string, AbortController>();
   private queue: Promise<void> = Promise.resolve();
   private writes: Promise<void> = Promise.resolve();
   private scanRunning: Promise<Clip[]> | undefined;
   private refreshRunning: Promise<Clip[]> | undefined;
   private registeringSources = new Map<string, string>();
   private changeStamp: string | undefined;
   private scanRetryNeeded = false;
   private metadataWritable = true;
   private fileChanges: Promise<void> = Promise.resolve();
   private fileMutation: Promise<void> | undefined;
   private cache = new Map<string, { stamp: string; info: MediaInfo }>();
   private thumbnailFiles: ThumbnailIndex;
   private thumbnailSources = new Map<string, string>();
   private thumbnailJobs = new Map<string, ThumbnailJob>();
   private thumbnailsRunning = new Map<string, Promise<void>>();
   private thumbnailFailed = new Set<string>();
   private thumbnailLifetime = new AbortController();
   private thumbnailPublish: ReturnType<typeof setTimeout> | undefined;
   // Renames, moves and deletions wait for ffmpeg to let go of the files, since Windows can't change an open file.
   private thumbnailsPaused = 0;
   private identities = new Map<string, { stamp: string; identity: string }>();
   private writtenMetadata: { snapshot: string; stamp: string } | undefined;
   private automaticJobs = new Set<string>();
   private stripJobs = new Map<string, StripJob>();
   private stripOrder = 0;
   private stripWorking = false;
   private stripFill: ReturnType<typeof setTimeout> | undefined;
   private stripFailed = new Set<string>();
   private activeOutputs = new Set<string>();
   private merging = new Set<string>();
   private loudnessStore: { root: string; cache: LoudnessCache } | undefined;
   private loudnessFill: ReturnType<typeof setTimeout> | undefined;
   private loudnessFilling = false;
   private loudnessFailed = new Set<string>();
   constructor(options: CollectionOptions = {}) {
      this.options = options;
   }
   get categories(): Category[] {
      return this.metadata.categories;
   }
   async enrichApplications(artworks: ApplicationArtwork[]): Promise<void> {
      if (this.opening || !this.scanned || !this.metadataWritable) return;
      await this.fileChanges;
      if (this.scanRunning) await this.scanRunning;
      const root = this.root;
      let changed = false;
      for (const art of artworks) {
         const previous = new Set(art.previousIds ?? []);
         previous.delete(art.id);
         const moved = new Set<string>();
         for (const clip of this.metadata.clips)
            if (clip.application && previous.has(clip.application.id)) {
               if (!this.applicationIcons[art.id] && this.applicationIcons[clip.application.id])
                  this.applicationIcons = { ...this.applicationIcons, [art.id]: this.applicationIcons[clip.application.id]! };
               clip.application = { ...clip.application, id: art.id };
               moved.add(clip.id);
            }
         const folders = this.metadata.applicationFolders;
         const folder = folders && !folders[art.id] ? [...previous].map((id) => folders[id]).find((value) => value !== undefined) : undefined;
         if (folder) this.metadata.applicationFolders = { ...folders, [art.id]: folder };
         const adopted = new Set<string>();
         const label = art.name ? normalizeApplicationLabel(art.name) : "";
         if (art.name && label && !genericSources.has(label.toLowerCase())) {
            const known = this.metadata.clips.find((clip) => clip.application?.id === art.id && clip.application.iconFile)?.application;
            for (const clip of this.metadata.clips)
               if (!clip.application && normalizeApplicationLabel(clip.source).toLowerCase() === label.toLowerCase()) {
                  clip.application = { id: art.id, name: art.name, ...(known?.iconFile ? { iconFile: known.iconFile } : {}) };
                  clip.source = art.name;
                  adopted.add(clip.id);
               }
         }
         if (moved.size || adopted.size || folder) {
            this.clips = this.clips.map((entry) =>
               adopted.has(entry.id)
                  ? { ...entry, applicationId: art.id, source: art.name! }
                  : moved.has(entry.id)
                    ? { ...entry, applicationId: art.id }
                    : entry
            );
            changed = true;
         }
         const clips = this.metadata.clips.filter((clip) => clip.application?.id === art.id);
         if (
            !clips.length ||
            (clips.every((clip) => !art.name || clip.application?.name === art.name) && (!art.icon || this.applicationIcons[art.id] === art.icon))
         )
            continue;
         const saved = await storeApplicationArtwork(root, art);
         if (this.root !== root) return;
         if (!saved) continue;
         for (const clip of clips) clip.application = { ...clip.application!, ...saved };
         this.clips = this.clips.map((clip) => (clip.applicationId === art.id && art.name ? { ...clip, source: art.name } : clip));
         if (saved.iconFile) this.applicationIcons = { ...this.applicationIcons, [art.id]: art.icon };
         changed = true;
      }
      if (changed) {
         await this.writeMetadata();
         this.notify();
      }
   }
   get pendingJobs(): Job[] {
      return this.jobs.filter((job) => job.state === "queued" || job.state === "running");
   }
   finishFileChanges(): Promise<void> {
      return this.fileChanges;
   }
   async jobsSettled(): Promise<void> {
      while (this.pendingJobs.length) await this.queue.catch(() => undefined);
   }
   private notify() {
      this.options.onChange?.();
   }
   private warn(text: string, level: "log" | "warning" | "error" = "warning") {
      if (!this.warnings.includes(text)) {
         this.warnings.push(text);
         this.options.onWarning?.(text, level);
      }
   }
   private url(path: string) {
      return this.options.mediaUrl?.(path) ?? pathToFileURL(path).href;
   }
   keyframeStrip(id: string): Promise<KeyframeStrip | null> {
      return this.requestStrip(this.visible(id), this.stored(id), ++this.stripOrder, true);
   }
   private stripFile(identity: string, duration: number) {
      return join(this.root, ".acroclip", "thumbnails", `${identity}.keyframes-v2-${keyframeStripFrames(duration)}.jpg`);
   }
   private async requestStrip(clip: Clip, stored: StoredClip, order: number, existing: boolean): Promise<KeyframeStrip | null> {
      if (clip.originalMissing || !(clip.duration > 0)) return null;
      const frames = keyframeStripFrames(clip.duration);
      const root = this.root;
      const output = this.stripFile(stored.identity, clip.duration);
      const strip: KeyframeStrip = { url: this.url(output), frames, columns: keyframeStripColumns(frames) };
      const pending = this.stripJobs.get(output);
      if (pending) {
         pending.order = Math.max(pending.order, order);
         return pending.promise;
      }
      if (
         existing &&
         (await stat(output).then(
            (info) => info.size > 0,
            () => false
         ))
      )
         return strip;
      let settle!: (result: Promise<KeyframeStrip | null>) => void;
      const promise = new Promise<KeyframeStrip | null>((resolve) => (settle = resolve));
      this.stripJobs.set(output, {
         order,
         started: false,
         promise,
         run: async () => {
            const source = await this.resolveFile(stored);
            if (!source || this.root !== root) return null;
            await this.safeDirectory(dirname(output));
            await createKeyframeStrip(source, output, clip.duration, frames);
            return strip;
         },
         settle,
      });
      void this.makeStrips();
      return promise;
   }
   private scheduleStripFill() {
      if (!this.options.backgroundStrips) return;
      clearTimeout(this.stripFill);
      this.stripFill = setTimeout(
         () => void this.fillStrips().catch((error: unknown) => this.warn(`Hover previews could not be prepared: ${message(error)}`, "log")),
         3000
      );
      this.stripFill.unref?.();
   }
   private async fillStrips(): Promise<void> {
      const root = this.root;
      if (!root || this.phase !== "ready" || this.scanRetryNeeded) return;
      if (this.thumbnailJobs.size || this.thumbnailsRunning.size) {
         this.scheduleStripFill();
         return;
      }
      const directory = join(root, ".acroclip", "thumbnails");
      const names = new Set(await readdir(directory).catch(() => [] as string[]));
      if (root !== this.root) return;
      const known = new Set(this.metadata.clips.map((stored) => stored.identity));
      for (const name of names) {
         const match = /^([a-f0-9]{64})\.keyframes-v(\d+)-\d+\.jpg$/i.exec(name);
         if (match && (!known.has(match[1]!) || match[2] !== "2")) await rm(join(directory, name), { force: true }).catch(() => undefined);
      }
      const storedClips = new Map(this.metadata.clips.map((stored) => [stored.id, stored]));
      for (const clip of this.clips) {
         const stored = storedClips.get(clip.id);
         if (!stored || this.merging.has(clip.id) || clip.originalMissing || !(clip.duration > 0)) continue;
         const output = this.stripFile(stored.identity, clip.duration);
         if (names.has(basename(output)) || this.stripFailed.has(output)) continue;
         void this.requestStrip(clip, stored, clip.createdAt - 1e13, false).then(
            (strip) => strip || this.stripFailed.add(output),
            (error: unknown) => {
               this.stripFailed.add(output);
               this.warn(`Hover preview unavailable for ${clip.name}: ${message(error)}`, "log");
            }
         );
      }
      this.scheduleLoudnessFill();
   }
   private async makeStrips(): Promise<void> {
      if (this.stripWorking) return;
      this.stripWorking = true;
      try {
         for (;;) {
            let next: [string, StripJob] | undefined;
            for (const entry of this.stripJobs) if (!entry[1].started && (!next || entry[1].order > next[1].order)) next = entry;
            if (!next) {
               this.scheduleLoudnessFill(1000);
               return;
            }
            const [output, job] = next;
            job.started = true;
            const result = job.run();
            job.settle(result);
            await result.catch(() => undefined);
            this.stripJobs.delete(output);
         }
      } finally {
         this.stripWorking = false;
      }
   }
   private loudnessCache(root: string): LoudnessCache {
      if (this.loudnessStore?.root !== root) this.loudnessStore = { root, cache: new LoudnessCache(join(root, ".acroclip", "thumbnails", "loudness-v1.json")) };
      return this.loudnessStore.cache;
   }
   async storedLoudness(path: string): Promise<{ key: string; levels: number[] | undefined } | null> {
      const target = normal(resolve(path));
      const clip = this.clips.find((entry) => !entry.originalMissing && normal(entry.path) === target);
      const stored = clip && this.metadata.clips.find((entry) => entry.id === clip.id);
      if (!stored || !/^[a-f0-9]{64}$/i.test(stored.identity) || !this.root) return null;
      return { key: stored.identity, levels: await this.loudnessCache(this.root).get(stored.identity) };
   }
   async storeLoudness(key: string, levels: readonly number[]): Promise<void> {
      const root = this.root;
      if (!root) return;
      const cache = this.loudnessCache(root);
      await this.safeDirectory(dirname(cache.file));
      if (root === this.root) await cache.set(key, levels);
   }
   flushLoudness(): Promise<void> {
      return this.loudnessStore?.cache.flush() ?? Promise.resolve();
   }
   private scheduleLoudnessFill(delay = 3000) {
      if (!this.options.backgroundStrips) return;
      clearTimeout(this.loudnessFill);
      this.loudnessFill = setTimeout(
         () => void this.fillLoudness().catch((error: unknown) => this.warn(`Peak moments could not be prepared: ${message(error)}`, "log")),
         delay
      );
      this.loudnessFill.unref?.();
   }
   private async fillLoudness(): Promise<void> {
      const root = this.root;
      if (this.loudnessFilling || !root || this.phase !== "ready" || this.scanRetryNeeded) return;
      this.loudnessFilling = true;
      try {
         const cache = this.loudnessCache(root);
         const storedClips = new Map(this.metadata.clips.map((stored) => [stored.id, stored]));
         for (const clip of [...this.clips].sort((a, b) => b.createdAt - a.createdAt)) {
            if (root !== this.root || this.phase !== "ready") return;
            if (this.thumbnailJobs.size || this.thumbnailsRunning.size || this.stripJobs.size) {
               this.scheduleLoudnessFill();
               return;
            }
            const stored = storedClips.get(clip.id);
            if (!stored || this.merging.has(clip.id) || clip.originalMissing || !(clip.duration > 0) || this.loudnessFailed.has(stored.identity)) continue;
            if ((await cache.get(stored.identity)) !== undefined) continue;
            const source = await this.resolveFile(stored);
            if (!source || root !== this.root) continue;
            try {
               await this.storeLoudness(stored.identity, clip.tracks.length ? await loudnessEnvelope(source, clip.duration, 240) : []);
            } catch (error) {
               this.loudnessFailed.add(stored.identity);
               this.warn(`Peak moments unavailable for ${clip.name}: ${message(error)}`, "log");
            }
         }
         if (root === this.root) await cache.retain(new Set(this.metadata.clips.map((stored) => stored.identity)));
      } finally {
         this.loudnessFilling = false;
      }
   }
   async statsDirectory(root: string): Promise<string> {
      if (root !== this.root) throw new Error("The collection changed before stats were written.");
      const directory = join(root, ".acroclip", "stats");
      await this.safeDirectory(directory);
      return directory;
   }
   private metaPath() {
      return join(this.root, ".acroclip", "collection.json");
   }

   async clearCache(): Promise<void> {
      const root = this.root;
      if (!root) return;
      if (this.pendingJobs.length) throw new Error("Finish or cancel shareable creation before clearing the cache.");
      await this.fileChanges;
      if (this.refreshRunning) await this.refreshRunning.catch(() => undefined);
      if (this.scanRunning) await this.scanRunning.catch(() => undefined);
      if (root !== this.root) throw new Error("The collection changed before the cache was cleared.");
      this.playbackLifetime.abort();
      this.playbackLifetime = new AbortController();
      this.playbackCache.cancelAll();
      this.stripFailed.clear();
      this.loudnessFailed.clear();
      this.loudnessStore?.cache.discard();
      this.loudnessStore = undefined;
      await this.stopThumbnails();
      for (const folder of ["thumbnails", "playback"]) await rm(join(root, ".acroclip", folder), { recursive: true, force: true });
      await this.open(root);
   }

   async open(root: string): Promise<void> {
      this.opening = true;
      try {
         await this.openCollection(root);
      } catch (error) {
         this.phase = "error";
         this.scanError = message(error);
         this.notify();
         throw error;
      } finally {
         this.opening = false;
      }
      await this.enrichApplications(this.options.applications?.() ?? []);
   }
   private async openCollection(root: string): Promise<void> {
      await this.fileChanges;
      if (this.pendingJobs.length) throw new Error("Finish or cancel shareable creation before changing folders.");
      if (this.refreshRunning) await this.refreshRunning.catch(() => undefined);
      if (this.scanRunning) await this.scanRunning;
      await this.writes;
      await mkdir(resolve(root), { recursive: true });
      const nextRoot = await realpath(resolve(root));
      this.playbackLifetime.abort();
      this.playbackLifetime = new AbortController();
      this.root = nextRoot;
      await this.safeDirectory(join(this.root, ".acroclip"));
      hideFolder(join(this.root, ".acroclip"));
      this.playbackCache.cancelAll();
      await this.stopThumbnails();
      this.thumbnailFiles = undefined;
      this.thumbnailSources.clear();
      this.thumbnailFailed.clear();
      this.cache.clear();
      this.identities.clear();
      this.writtenMetadata = undefined;
      this.warnings = [];
      this.clips = [];
      this.folders = [];
      this.applicationIcons = {};
      this.artworkCache.clear();
      this.scanned = false;
      this.changeStamp = undefined;
      this.discovery = undefined;
      this.phase = "loading";
      this.scanError = "";
      this.metadataWritable = true;
      this.metadata = { version: 1, collectionId: randomUUID(), clips: [], categories: [] };
      this.notify();
      let broken = false;
      for (const path of [this.metaPath(), `${this.metaPath()}.bak`]) {
         try {
            this.metadata = metadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
            if (path === this.metaPath())
               this.writtenMetadata = {
                  snapshot: JSON.stringify(this.metadata, null, 2),
                  stamp: fileStamp(await stat(path, { bigint: true })),
               };
            if (broken) this.warn("Collection info was restored from its backup. Recent tag or shareable changes may be missing.");
            broken = false;
            break;
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") broken = true;
         }
      }
      if (broken) {
         this.metadataWritable = false;
         this.warn("Collection info is damaged. Your videos still play, but tags and shareables are locked so the backup stays intact.", "error");
      }
      if (this.metadataWritable && this.metadata.viewsTrackedSince === undefined) this.metadata.viewsTrackedSince = Date.now();
      await this.recoverSwaps().catch((error: unknown) => this.warn(`Couldn't check for interrupted trims: ${message(error)}`, "log"));
      this.seedIdentities();
      this.thumbnailFiles = await this.thumbnailIndex();
      this.clips = this.thumbnailFiles
         ? this.metadata.clips.flatMap((stored) => {
              const clip = this.previewClip(stored);
              return clip ? [clip] : [];
           })
         : [];
      this.applicationIcons = await this.applicationArtwork(new Set(this.clips.map((clip) => clip.id)));
      this.notify();
      await this.scan();
      void this.playbackCache.prune(join(this.root, ".acroclip", "playback"));
   }

   private seedIdentities(): void {
      for (const clip of this.metadata.clips)
         for (const [file, stamp] of [[clip, clip.preview?.stamp], ...clip.shareables.map((share) => [share, share.stamp] as const)] as const)
            if (stamp && safeRelative(file.relativePath)) this.identities.set(resolve(this.root, file.relativePath), { stamp, identity: file.identity });
   }

   private async applicationArtwork(visibleIds: ReadonlySet<string>): Promise<Record<string, string>> {
      const reads = new Map<string, Promise<string | undefined>>();
      const owners: Array<[id: string, file: string]> = [];
      for (const stored of this.metadata.clips) {
         const application = stored.application;
         if (!application?.iconFile || !visibleIds.has(stored.id)) continue;
         const file = application.iconFile;
         if (!reads.has(file)) {
            if (reads.size >= 512) continue;
            const cached = this.artworkCache.get(file);
            reads.set(
               file,
               cached
                  ? Promise.resolve(cached)
                  : readApplicationArtwork(this.root, application).then((image) => {
                       if (image) {
                          if (this.artworkCache.size >= 512) this.artworkCache.delete(this.artworkCache.keys().next().value!);
                          this.artworkCache.set(file, image);
                       }
                       return image;
                    })
            );
         }
         owners.push([application.id, file]);
      }
      const images = new Map(await Promise.all([...reads].map(async ([file, read]) => [file, await read] as const)));
      const artwork: Record<string, string> = {};
      for (const [id, file] of owners) {
         const image = images.get(file);
         if (image) artwork[id] = image;
      }
      return artwork;
   }

   private async thumbnailIndex(): Promise<ThumbnailIndex> {
      const directory = join(this.root, ".acroclip", "thumbnails");
      try {
         await this.safeDirectory(directory);
         const entries = await readdir(directory, { withFileTypes: true });
         return { directory, files: new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)) };
      } catch (error) {
         this.warn(`Preview thumbnails are unavailable: ${message(error)}`, "log");
         return undefined;
      }
   }

   private previewClip(stored: StoredClip): Clip | undefined {
      if (stored.previewUnavailable || !safeRelative(stored.relativePath) || !/^[a-f0-9]{64}$/i.test(stored.identity)) return;
      const path = resolve(this.root, stored.relativePath);
      if (!withinRoot(this.root, path)) return;
      const shares: Shareable[] = stored.shareables
         .filter((share) => !share.stale && safeRelative(share.relativePath) && withinRoot(this.root, resolve(this.root, share.relativePath)))
         .map((share) => ({
            id: share.id,
            path: resolve(this.root, share.relativePath),
            relativePath: share.relativePath,
            size: share.size,
            targetMB: share.targetMB,
            createdAt: share.createdAt,
         }));
      this.thumbnailSources.set(stored.id, stored.identity);
      return clipRecord(
         stored,
         {
            path,
            relativePath: stored.relativePath,
            size: stored.preview?.size ?? 0,
            thumbnail: this.thumbnailUrl(stored.identity),
            playbackUrl: this.url(path),
            shareables: shares,
            availability: "unverified",
            ...this.untrimmedRecord(stored),
         },
         stored.preview?.info,
         this.metadata.viewsTrackedSince
      );
   }

   private async verifiedShareables(stored: StoredClip, retained: Set<string>): Promise<Shareable[]> {
      const shares: Shareable[] = [];
      for (const share of stored.shareables) {
         if (share.stale) continue;
         const located = await this.resolveFile(share, true);
         if (!located) continue;
         retained.add(located);
         share.stamp = this.identities.get(located)?.stamp;
         shares.push({
            id: share.id,
            path: located,
            relativePath: share.relativePath,
            size: (await stat(located)).size,
            targetMB: share.targetMB,
            createdAt: share.createdAt,
         });
      }
      return shares;
   }

   private async safeDirectory(path: string): Promise<void> {
      if (!withinRoot(this.root, path)) throw new Error("The folder is outside this collection.");
      let existing = path;
      while (true) {
         try {
            const actual = await realpath(existing);
            if (!withinRoot(this.root, actual)) throw new Error("A collection folder points outside the collection.");
            break;
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            const parent = dirname(existing);
            if (parent === existing) throw error;
            existing = parent;
         }
      }
      await mkdir(path, { recursive: true });
      if (!withinRoot(this.root, await realpath(path))) throw new Error("The folder points outside this collection.");
   }

   private async writeMetadata(): Promise<void> {
      if (!this.metadataWritable) throw new Error("Changes are locked while collection info is damaged.");
      const snapshot = JSON.stringify(this.metadata, null, 2);
      const path = this.metaPath();
      const write = this.writes
         .catch(() => undefined)
         .then(async () => {
            const existing = await stat(path, { bigint: true }).catch(() => undefined);
            const ours = !!existing && this.writtenMetadata?.stamp === fileStamp(existing);
            if (ours && this.writtenMetadata?.snapshot === snapshot) return;
            await this.safeDirectory(dirname(path));
            const temporary = `${path}.${randomUUID()}.tmp`;
            try {
               const handle = await open(temporary, "wx");
               try {
                  await handle.writeFile(snapshot);
                  await handle.sync();
               } finally {
                  await handle.close();
               }
               // Never rotate a damaged primary over the known-good recovery copy.
               try {
                  if (!ours) metadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
                  await copyFile(path, `${path}.bak`);
               } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError) && !(error instanceof z.ZodError)) throw error;
               }
               await rename(temporary, path);
               this.writtenMetadata = { snapshot, stamp: fileStamp(await stat(path, { bigint: true })) };
            } finally {
               await rm(temporary, { force: true });
            }
         });
      this.writes = write;
      await write;
   }

   private async scanIdentity(path: string, stamp?: BigIntStats): Promise<string> {
      const key = fileStamp(stamp ?? (await stat(path, { bigint: true })));
      const previous = this.identities.get(path);
      if (previous?.stamp === key) return previous.identity;
      const identity = await fileIdentity(path);
      // A changing file must not retain an identity under its earlier stamp.
      if (fileStamp(await stat(path, { bigint: true })) === key) this.identities.set(path, { stamp: key, identity });
      else this.identities.delete(path);
      return identity;
   }

   private async cachedMedia(actual: string, fileStat: BigIntStats, preview?: z.infer<typeof previewSchema>) {
      const stamp = fileStamp(fileStat);
      let cached = this.cache.get(actual);
      if (!cached || cached.stamp !== stamp) {
         cached = { stamp, info: preview?.stamp === stamp ? preview.info : await probe(actual) };
         this.cache.set(actual, cached);
      }
      return cached;
   }
   private thumbnailUrl(identity: string | undefined): string {
      const thumbnails = this.thumbnailFiles;
      if (!thumbnails || !identity) return "";
      const name = [thumbnailName(identity), ...legacyThumbnailNames(identity)].find((file) => thumbnails.files.has(file));
      return name ? this.url(join(thumbnails.directory, name)) : "";
   }
   private wantThumbnail(clipId: string, identity: string, source: string, duration: number, createdAt: number): string {
      this.thumbnailSources.set(clipId, identity);
      const thumbnails = this.thumbnailFiles;
      if (thumbnails && !thumbnails.files.has(thumbnailName(identity)) && !this.thumbnailFailed.has(identity) && !this.thumbnailsRunning.has(identity)) {
         const queued = this.thumbnailJobs.get(identity);
         if (queued) Object.assign(queued, { source, duration, order: Math.max(queued.order, createdAt) });
         else this.thumbnailJobs.set(identity, { identity, source, duration, order: createdAt });
         this.makeThumbnails();
      }
      return this.thumbnailUrl(identity);
   }
   private withThumbnails(clips: Clip[]): Clip[] {
      let changed = false;
      const next = clips.map((clip) => {
         const thumbnail = this.thumbnailUrl(this.thumbnailSources.get(clip.id));
         if (!thumbnail || thumbnail === clip.thumbnail) return clip;
         changed = true;
         return { ...clip, thumbnail };
      });
      return changed ? next : clips;
   }
   private thumbnailLimit(): number {
      return Math.max(1, Math.min(8, this.options.thumbnailConcurrency?.() ?? 2));
   }
   private makeThumbnails(): void {
      const thumbnails = this.thumbnailFiles;
      if (!thumbnails || this.thumbnailsPaused) return;
      while (this.thumbnailsRunning.size < this.thumbnailLimit()) {
         let next: ThumbnailJob | undefined;
         for (const job of this.thumbnailJobs.values()) if (!next || job.order > next.order) next = job;
         if (!next) return;
         this.thumbnailJobs.delete(next.identity);
         const { identity } = next;
         this.thumbnailsRunning.set(
            identity,
            this.makeThumbnail(next, thumbnails, this.thumbnailLifetime.signal).finally(() => {
               this.thumbnailsRunning.delete(identity);
               this.makeThumbnails();
            })
         );
      }
   }
   private async makeThumbnail(job: ThumbnailJob, thumbnails: NonNullable<ThumbnailIndex>, signal: AbortSignal): Promise<void> {
      const name = thumbnailName(job.identity);
      const path = join(thumbnails.directory, name);
      const temporary = `${path}.${randomUUID()}.jpg`;
      try {
         await createThumbnail(job.source, temporary, job.duration, { signal });
         if (signal.aborted) return;
         await rename(temporary, path);
         // A scan listing the folder mid-job would replace this job's listing and miss the new file.
         const current = this.thumbnailFiles;
         const indexes = current && current !== thumbnails && current.directory === thumbnails.directory ? [thumbnails, current] : [thumbnails];
         for (const index of indexes) index.files.add(name);
         for (const old of legacyThumbnailNames(job.identity)) {
            let listed = false;
            for (const index of indexes) listed = index.files.delete(old) || listed;
            if (listed) await rm(join(thumbnails.directory, old), { force: true }).catch(() => undefined);
         }
         this.publishThumbnails();
      } catch (error) {
         if (signal.aborted) return;
         if (!existsSync(job.source)) return;
         this.thumbnailFailed.add(job.identity);
         this.warn(`Preview thumbnail unavailable for ${basename(job.source)}: ${message(error)}`, "log");
      } finally {
         await rm(temporary, { force: true }).catch(() => undefined);
      }
   }
   private publishThumbnails(): void {
      if (this.thumbnailPublish) return;
      this.thumbnailPublish = setTimeout(() => {
         this.thumbnailPublish = undefined;
         const clips = this.withThumbnails(this.clips);
         if (clips === this.clips) return;
         this.clips = clips;
         this.notify();
      }, 120);
      this.thumbnailPublish.unref?.();
   }
   private async stopThumbnails(): Promise<void> {
      this.thumbnailJobs.clear();
      this.thumbnailLifetime.abort();
      this.thumbnailLifetime = new AbortController();
      clearTimeout(this.thumbnailPublish);
      this.thumbnailPublish = undefined;
      await Promise.all(this.thumbnailsRunning.values());
   }
   private async thumbnailNow(clipId: string): Promise<void> {
      const identity = this.thumbnailSources.get(clipId);
      if (!identity) return;
      const queued = this.thumbnailJobs.get(identity);
      if (queued) queued.order = Infinity;
      while (this.thumbnailJobs.has(identity) || this.thumbnailsRunning.has(identity)) {
         this.makeThumbnails();
         const running = this.thumbnailsRunning.get(identity);
         if (running) await running;
         else if (this.thumbnailsPaused || !this.thumbnailFiles || !this.thumbnailsRunning.size) return;
         else await Promise.race(this.thumbnailsRunning.values());
      }
      const clips = this.withThumbnails(this.clips);
      if (clips !== this.clips) {
         this.clips = clips;
         this.notify();
      }
   }
   async thumbnailsSettled(): Promise<void> {
      while (this.thumbnailsRunning.size) await Promise.all(this.thumbnailsRunning.values());
      if (this.thumbnailPublish) {
         clearTimeout(this.thumbnailPublish);
         this.thumbnailPublish = undefined;
         const clips = this.withThumbnails(this.clips);
         if (clips !== this.clips) {
            this.clips = clips;
            this.notify();
         }
      }
   }

   private async resolveFile(file: StoredFile, scanning = false): Promise<string | undefined> {
      const identity = (path: string) => (scanning ? this.scanIdentity(path) : fileIdentity(path));
      if (safeRelative(file.relativePath)) {
         const path = resolve(this.root, file.relativePath);
         try {
            const actual = await realpath(path);
            if (withinRoot(this.root, actual) && (await identity(actual)) === file.identity) return actual;
         } catch (error) {
            if (scanning && !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
         }
      }
      try {
         const actual = await realpath(file.absolutePath);
         if ((await identity(actual)) !== file.identity) return undefined;
         if (!withinRoot(this.root, actual)) {
            this.warn("A clip's video is outside this collection. Move it back into the collection folder to use it here.");
            return undefined;
         }
         file.relativePath = relative(this.root, actual);
         file.absolutePath = actual;
         return actual;
      } catch (error) {
         if (scanning && !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
         return undefined;
      }
   }

   private async shareablesOwned(): Promise<boolean> {
      try {
         const marker: unknown = JSON.parse(await readFile(join(this.root, "shareables", ".acroclip-owner.json"), "utf8"));
         return typeof marker === "object" && marker !== null && "collectionId" in marker && marker.collectionId === this.metadata.collectionId;
      } catch {
         return false;
      }
   }

   refresh(): Promise<Clip[]> {
      if (this.scanRunning) return this.scanRunning;
      if (this.refreshRunning) return this.refreshRunning;
      if (this.opening || !this.root) return Promise.resolve(this.clips);
      this.refreshRunning = (async () => {
         try {
            const [stamp, metadataCurrent] = await Promise.all([this.collectionStamp(), this.metadataCurrent()]);
            if (this.phase === "ready" && stamp === this.changeStamp && metadataCurrent) return this.clips;
            return await this.scan();
         } catch (error) {
            const text = message(error);
            if (this.phase !== "error" || this.scanError !== text) {
               this.phase = "error";
               this.scanError = text;
               this.notify();
            }
            throw error;
         }
      })().finally(() => {
         this.refreshRunning = undefined;
      });
      return this.refreshRunning;
   }
   private async metadataCurrent(): Promise<boolean> {
      if (!this.metadataWritable) return true;
      try {
         return this.writtenMetadata?.stamp === fileStamp(await stat(this.metaPath(), { bigint: true }));
      } catch (error) {
         if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
         return false;
      }
   }
   private async collectionStamp(): Promise<string> {
      if (!this.root) return "";
      const hash = createHash("sha256");
      const ownedShares = await this.shareablesOwned();
      const registeredPaths = new Set(this.metadata.clips.map((clip) => normal(resolve(this.root, clip.relativePath))));
      const fileRecord = async (path: string): Promise<string> => {
         try {
            return JSON.stringify([relative(this.root, path), fileStamp(await stat(path, { bigint: true }))]);
         } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
            return JSON.stringify([relative(this.root, path), "missing"]);
         }
      };
      const walk = async (directory: string): Promise<void> => {
         if (!withinRoot(this.root, await realpath(directory))) return;
         hash.update(JSON.stringify([relative(this.root, directory), fileStamp(await stat(directory, { bigint: true }))]));
         const entries = await readdir(directory, { withFileTypes: true });
         entries.sort((a, b) => a.name.localeCompare(b.name));
         const records = await mapConcurrent(entries, 4, async (entry) => {
            if (!entry.isFile() || !supported.has(extname(entry.name).toLowerCase()) || entry.name.startsWith(".acroclip-")) return;
            const path = join(directory, entry.name);
            if (/\.(mkv|mp4)\.saving\.(mkv|mp4)$/i.test(entry.name) && !registeredPaths.has(normal(path))) return;
            return fileRecord(path);
         });
         for (const [index, entry] of entries.entries()) {
            if (entry.isSymbolicLink() || entry.name === ".acroclip") continue;
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
               if (directory === this.root && entry.name === "shareables" && ownedShares) continue;
               try {
                  await walk(path);
               } catch (error) {
                  if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
                  hash.update(JSON.stringify([relative(this.root, path), "missing"]));
               }
            } else if (records[index]) hash.update(records[index]);
         }
      };
      await walk(this.root);
      const shares = [...new Set(this.metadata.clips.flatMap((clip) => clip.shareables.map((share) => share.relativePath)))].sort();
      const records = await mapConcurrent(shares, 4, async (path) => {
         if (!safeRelative(path)) return;
         const full = resolve(this.root, path);
         return withinRoot(this.root, full) ? fileRecord(full) : undefined;
      });
      for (const record of records) if (record) hash.update(record);
      return hash.digest("hex");
   }
   private async scanWithStamp(): Promise<Clip[]> {
      // Snapshot before scanning, so edits during a scan trigger the next poll instead of being missed.
      const stamp = await this.collectionStamp();
      const clips = await this.scanCollection();
      this.changeStamp = this.scanRetryNeeded ? undefined : stamp;
      return clips;
   }
   scan(): Promise<Clip[]> {
      if (this.fileMutation) return this.fileMutation.then(() => this.scan());
      if (this.scanRunning) return this.scanRunning;
      this.phase = this.scanned ? "refreshing" : "loading";
      this.scanError = "";
      this.scanRunning = this.scanWithStamp()
         .then(
            (clips) => {
               this.scanned = true;
               this.phase = "ready";
               this.scheduleStripFill();
               return clips;
            },
            (error: unknown) => {
               this.phase = "error";
               this.scanError = message(error);
               throw error;
            }
         )
         .finally(() => {
            this.scanRunning = undefined;
            this.notify();
         });
      this.notify();
      return this.scanRunning;
   }
   private async scanCollection(): Promise<Clip[]> {
      if (!this.root) return [];
      this.scanRetryNeeded = false;
      const files: string[] = [];
      const folders: string[] = [];
      const ownedShares = await this.shareablesOwned();
      const counts: Record<string, number> = {};
      let discoveryPublishedAt = 0;
      const publishDiscovery = (complete: boolean) => {
         if (this.scanned) return;
         if (!complete && Date.now() - discoveryPublishedAt < 50) return;
         discoveryPublishedAt = Date.now();
         this.discovery = { videos: files.length, byFolder: { ...counts }, complete };
         this.folders = [...folders].sort((a, b) => a.localeCompare(b));
         this.notify();
      };
      const walk = async (directory: string): Promise<void> => {
         const entries = await (async () => {
            try {
               if (!withinRoot(this.root, await realpath(directory))) return [];
               const children = await readdir(directory, { withFileTypes: true });
               if (directory !== this.root) folders.push(relative(this.root, directory).replaceAll("\\", "/"));
               return children;
            } catch (error) {
               if (directory === this.root || !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
               return [];
            }
         })();
         const directories: string[] = [];
         const key = relative(this.root, directory).replaceAll("\\", "/");
         counts[key] = 0;
         for (const entry of entries) {
            if (entry.isSymbolicLink() || entry.name === ".acroclip") continue;
            const path = join(directory, entry.name);
            if (entry.isFile() && outputTemporary.test(entry.name)) {
               if (!this.activeOutputs.has(normal(path))) await rm(path, { force: true }).catch(() => undefined);
               continue;
            }
            if (entry.isDirectory()) {
               if (directory === this.root && entry.name === "shareables" && ownedShares) continue;
               directories.push(path);
            } else if (entry.isFile() && supported.has(extname(entry.name).toLowerCase()) && !entry.name.startsWith(".acroclip-")) {
               if (/\.(mkv|mp4)\.saving\.(mkv|mp4)$/i.test(entry.name)) {
                  const stored = this.metadata.clips.find(
                     (clip) => safeRelative(clip.relativePath) && normal(resolve(this.root, clip.relativePath)) === normal(path)
                  );
                  if (!stored) continue;
                  const completed = await this.resolveFile(stored, true);
                  if (!completed || normal(completed) !== normal(await realpath(path))) continue;
               }
               files.push(path);
               counts[key] = (counts[key] ?? 0) + 1;
            }
         }
         publishDiscovery(false);
         for (const child of directories) await walk(child);
      };
      await walk(this.root);
      publishDiscovery(true);
      const result: Clip[] = [];
      const used = new Set<string>();
      const retainedPaths = new Set<string>();
      const currentRelativePaths = new Set(files.map((file) => relative(this.root, file)));
      const byPath = new Map<string, StoredClip[]>();
      const byIdentity = new Map<string, StoredClip[]>();
      for (const clip of this.metadata.clips) {
         const paths = byPath.get(clip.relativePath) ?? [];
         paths.push(clip);
         byPath.set(clip.relativePath, paths);
         const identities = byIdentity.get(clip.identity) ?? [];
         identities.push(clip);
         byIdentity.set(clip.identity, identities);
      }
      const prior = this.clips;
      const listed = await this.thumbnailIndex();
      if (listed && this.thumbnailFiles?.directory === listed.directory) for (const name of this.thumbnailFiles.files) listed.files.add(name);
      this.thumbnailFiles = listed;
      let publishedAt = 0;
      const publishProgress = () => {
         if (this.scanned || !result.length || Date.now() - publishedAt < 150) return;
         publishedAt = Date.now();
         const ids = new Set(result.map((clip) => clip.id)),
            paths = new Set(result.map((clip) => normal(clip.path)));
         this.clips = this.withThumbnails([...result, ...prior.filter((clip) => !ids.has(clip.id) && !paths.has(normal(clip.path)))]).sort(
            (a, b) => b.createdAt - a.createdAt || a.relativePath.localeCompare(b.relativePath)
         );
         this.notify();
      };
      let cursor = 0;
      const concurrencyLimit = () => Math.max(1, Math.min(8, this.options.scanConcurrency?.() ?? 1));
      const readNext = async (worker: number) => {
         while (cursor < files.length) {
            if (worker >= concurrencyLimit()) return;
            const path = files[cursor++]!;
            try {
               const actual = await realpath(path);
               if (!withinRoot(this.root, actual)) continue;
               const fileStat = await stat(actual, { bigint: true });
               const identity = await this.scanIdentity(actual, fileStat);
               retainedPaths.add(actual);
               const rel = relative(this.root, actual);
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
                  this.metadata.clips.push(stored);
               }
               used.add(stored.id);
               const renamedFrom = stored.relativePath !== rel ? basename(stored.relativePath, extname(stored.relativePath)) : undefined;
               if (renamedFrom !== undefined && stored.name === renamedFrom) stored.name = basename(actual, extname(actual));
               stored.relativePath = rel;
               stored.absolutePath = actual;
               const cached = await this.cachedMedia(actual, fileStat, stored.preview);
               const { tag, ...info } = cached.info;
               if (discovered && tag) {
                  if (tag.source) stored.source = tag.source;
                  if (tag.application) stored.application = { id: tag.application.id, ...(tag.application.name ? { name: tag.application.name } : {}) };
                  if (tag.savedAt) stored.createdAt = tag.savedAt;
               }
               stored.previewUnavailable = undefined;
               stored.preview = { stamp: fileStamp(fileStat), size: Number(fileStat.size), info };
               await this.checkUntrimmed(stored);
               const recordingSource = this.registeringSources.get(normal(actual));
               if (recordingSource !== undefined) stored.source = recordingSource;
               // The tag is the record of how a clip was captured, so it wins. AcroClip's own older clips,
               // known by a tag or a source it set, get a one-time guess. A video from elsewhere gets none.
               if (tag?.mode) stored.capture = captureDetails({ ...tag, mode: tag.mode });
               else if (!stored.capture && (tag || stored.source !== "Unknown")) {
                  const guess = this.options.assumeCapture?.();
                  if (guess) stored.capture = guess;
               }
               result.push(
                  clipRecord(
                     stored,
                     {
                        path: actual,
                        relativePath: rel,
                        size: Number(fileStat.size),
                        thumbnail: this.wantThumbnail(stored.id, identity, actual, info.duration, stored.createdAt),
                        playbackUrl: this.url(actual),
                        shareables: await this.verifiedShareables(stored, retainedPaths),
                        ...this.untrimmedRecord(stored),
                     },
                     cached.info,
                     this.metadata.viewsTrackedSince
                  )
               );
            } catch (error) {
               this.scanRetryNeeded = true;
               const previous = this.clips.find((clip) => normal(clip.path) === normal(path));
               if (previous) {
                  result.push({ ...previous, availability: "unverified" });
                  used.add(previous.id);
               }
               this.warn(`Couldn't read ${basename(path)}. It may be damaged or still being written.`);
               this.warn(`Could not read ${basename(path)}: ${message(error)}`, "log");
            }
            publishProgress();
         }
      };
      await Promise.all(Array.from({ length: concurrencyLimit() }, (_, worker) => readNext(worker)));
      for (const stored of this.metadata.clips.filter((clip) => !used.has(clip.id))) {
         try {
            const original = await this.resolveFile(stored, true);
            const originalPath = original ?? resolve(this.root, stored.relativePath);
            if (!safeRelative(stored.relativePath) || !withinRoot(this.root, originalPath)) continue;
            const shares = await this.verifiedShareables(stored, retainedPaths);
            const available = original ?? shares[0]?.path;
            if (!available) {
               stored.preview = undefined;
               stored.previewUnavailable = true;
               continue;
            }
            const actualStat = await stat(available, { bigint: true });
            const identity = await this.scanIdentity(available, actualStat);
            const cached = await this.cachedMedia(available, actualStat);
            retainedPaths.add(available);
            used.add(stored.id);
            result.push(
               clipRecord(
                  stored,
                  {
                     path: originalPath,
                     relativePath: stored.relativePath,
                     size: original ? Number(actualStat.size) : 0,
                     thumbnail: this.wantThumbnail(stored.id, identity, available, cached.info.duration, stored.createdAt),
                     playbackUrl: original ? this.url(original) : "",
                     shareables: shares,
                     ...(!original ? { originalMissing: true } : {}),
                  },
                  cached.info,
                  this.metadata.viewsTrackedSince
               )
            );
         } catch (error) {
            this.scanRetryNeeded = true;
            const previous = this.clips.find((clip) => clip.id === stored.id);
            if (previous) result.push({ ...previous, availability: "unverified" });
            this.warn(`Could not open retained shareables for ${stored.name}: ${message(error)}`, "log");
         }
      }
      this.applicationIcons = await this.applicationArtwork(new Set(result.map((clip) => clip.id)));
      this.folders = folders.sort((a, b) => a.localeCompare(b));
      const tags = new Map(this.metadata.clips.map((stored) => [stored.id, stored.categories]));
      for (const clip of result) clip.categories = [...(tags.get(clip.id) ?? clip.categories)];
      const visible = new Set(result.map((clip) => clip.id));
      for (const id of this.thumbnailSources.keys()) if (!visible.has(id)) this.thumbnailSources.delete(id);
      this.clips = this.withThumbnails(result).sort((a, b) => b.createdAt - a.createdAt || a.relativePath.localeCompare(b.relativePath));
      for (const path of this.identities.keys()) if (!retainedPaths.has(path)) this.identities.delete(path);
      for (const path of this.cache.keys()) if (!retainedPaths.has(path)) this.cache.delete(path);
      if (this.metadataWritable) await this.writeMetadata();
      this.notify();
      return this.clips;
   }

   private stored(id: string): StoredClip {
      const clip = this.metadata.clips.find((entry) => entry.id === id);
      if (!clip) throw new Error("This clip is no longer in the collection.");
      return clip;
   }
   private visible(id: string): Clip {
      const clip = this.clips.find((entry) => entry.id === id);
      if (!clip) throw new Error("This video is missing.");
      return clip;
   }
   private changeFiles<T>(action: () => Promise<T>): Promise<T> {
      const root = this.root;
      const result = this.fileChanges.then(async () => {
         if (root !== this.root || this.opening || !this.scanned) throw new Error("Wait for the collection to finish opening.");
         if (!this.metadataWritable) throw new Error("Changing files is locked while collection info is damaged.");
         if (this.scanRunning) await this.scanRunning;
         this.thumbnailsPaused++;
         await Promise.all(this.thumbnailsRunning.values());
         let release!: () => void;
         this.fileMutation = new Promise<void>((resolve) => {
            release = resolve;
         });
         try {
            const value = await action();
            await this.writeMetadata();
            return value;
         } finally {
            this.fileMutation = undefined;
            release();
            this.thumbnailsPaused--;
            this.makeThumbnails();
            await this.scan();
         }
      });
      this.fileChanges = result.then(
         () => undefined,
         () => undefined
      );
      return result;
   }
   private async checkedFolder(path: string, allowRoot = true): Promise<string> {
      const folder = await collectionFolder(this.root, path, allowRoot);
      if (relative(this.root, folder).split(sep)[0]?.toLowerCase() === "shareables" && (await this.shareablesOwned()))
         throw new Error("AcroClip manages this shareables folder. Choose another folder.");
      return folder;
   }
   private checkFolderJobs(): void {
      this.options.beforeFolderChange?.();
      if (this.pendingJobs.length) throw new Error("Finish or cancel shareable exports before changing folders.");
   }
   createFolder(parent: string, name: string): Promise<string> {
      return this.changeFiles(async () => {
         const destination = join(await this.checkedFolder(parent), folderName(name));
         try {
            await mkdir(destination);
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A file or folder with that name already exists.", { cause: error });
            throw error;
         }
         return relative(this.root, destination).replaceAll("\\", "/");
      });
   }
   renameFolder(path: string, name: string): Promise<string> {
      return this.relocateFolder(path, undefined, folderName(name));
   }
   moveFolder(path: string, destination: string, fingerprint?: string): Promise<string> {
      return this.relocateFolder(path, destination, undefined, fingerprint);
   }
   private relocateFolder(path: string, parent?: string, name?: string, fingerprint?: string): Promise<string> {
      return this.changeFiles(async () => {
         this.checkFolderJobs();
         const source = await this.checkedFolder(path, false);
         if (fingerprint && (await folderContents(source, supported)).fingerprint !== fingerprint)
            throw new Error("The folder contents changed. Review the folder and try moving it again.");
         const targetParent = parent === undefined ? dirname(source) : await this.checkedFolder(parent);
         if (withinRoot(source, targetParent)) throw new Error("A folder can't move into itself or one of its subfolders.");
         const destination = join(targetParent, name ?? basename(source));
         if (normal(source) === normal(destination)) return relative(this.root, source).replaceAll("\\", "/");
         try {
            await lstat(destination);
            throw new Error("A file or folder with that name already exists. Choose another name or destination.");
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
         }
         await rename(source, destination);
         for (const clip of this.metadata.clips) {
            for (const file of [clip, ...clip.shareables]) {
               const original = resolve(this.root, file.relativePath);
               if (!withinRoot(source, original)) continue;
               const moved = join(destination, relative(source, original));
               file.relativePath = relative(this.root, moved);
               file.absolutePath = moved;
            }
         }
         return relative(this.root, destination).replaceAll("\\", "/");
      });
   }
   async inspectFolder(path: string): Promise<FolderContents> {
      return folderContents(await this.checkedFolder(path, false), supported);
   }
   trashFolder(path: string, fingerprint: string, trash: (path: string) => Promise<void>): Promise<void> {
      return this.changeFiles(async () => {
         this.checkFolderJobs();
         const directory = await this.checkedFolder(path, false);
         if ((await folderContents(directory, supported)).fingerprint !== fingerprint)
            throw new Error("The folder contents changed. Review the folder and try deleting it again.");
         await trash(directory);
         this.metadata.clips = this.metadata.clips.filter((clip) => {
            clip.shareables = clip.shareables.filter((share) => !withinRoot(directory, resolve(this.root, share.relativePath)));
            return !withinRoot(directory, resolve(this.root, clip.relativePath)) || clip.shareables.length > 0;
         });
      });
   }
   moveClip(id: string, destination: string): Promise<boolean> {
      return this.changeFiles(async () => {
         const target = await this.checkedFolder(destination);
         if (this.pendingJobs.some((job) => job.clipId === id)) throw new Error("Wait for the shareable to finish, or cancel it, before moving this clip.");
         const stored = this.stored(id);
         const source = await this.resolveFile(stored);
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
         stored.relativePath = relative(this.root, moved);
         stored.absolutePath = moved;
         stored.editedAt ??= Date.now();
         return true;
      });
   }
   async rename(id: string, name: string): Promise<void> {
      const cleaned = name.trim();
      if (!cleaned || cleaned.length > 200) throw new Error("Choose a clip name between 1 and 200 characters.");
      if (
         /[<>:"/\\|?*]/.test(cleaned) ||
         [...cleaned].some((character) => character.charCodeAt(0) < 32) ||
         /[. ]$/.test(cleaned) ||
         /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
      )
         throw new Error("That name contains characters reserved for files. Choose another name.");
      if (!this.metadataWritable) throw new Error("Renaming clips is locked while collection info is damaged.");
      if (this.pendingJobs.some((job) => job.clipId === id)) throw new Error("Wait for the shareable to finish, or cancel it, before renaming this clip.");
      const stored = this.stored(id);
      const original = await this.resolveFile(stored);
      if (!original) throw new Error("The original video moved or changed. Try again after the library updates.");
      const moves: { file: StoredFile; source: string; destination: string; removed: boolean }[] = [];
      const addMove = (file: StoredFile, source: string, filename: string) => {
         const destination = join(dirname(source), filename);
         if (normal(destination) !== normal(source)) moves.push({ file, source, destination, removed: false });
      };
      addMove(stored, original, `${cleaned}${extname(original)}`);
      for (const share of stored.shareables) {
         const source = await this.resolveFile(share);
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
            move.file.relativePath = relative(this.root, move.destination);
            move.file.absolutePath = move.destination;
         }
      } catch (error) {
         for (const move of moves) if (!move.removed) await rm(move.destination, { force: true });
         await this.writeMetadata();
         await this.scan();
         throw error;
      }
      stored.name = cleaned;
      stored.editedAt ??= Date.now();
      await this.writeMetadata();
      await this.scan();
   }
   async registerRecording(path: string, source: string, application?: ApplicationArtwork, grouped = false): Promise<Clip> {
      const actual = await realpath(path);
      if (!withinRoot(this.root, actual)) throw new Error("The saved clip is outside the collection.");
      // Registration scans publish before this returns, so pass the known source before they expose the recording.
      this.registeringSources.set(normal(actual), source);
      try {
         return await this.registerKnownRecording(actual, source, application, grouped);
      } finally {
         this.registeringSources.delete(normal(actual));
      }
   }
   applicationFolder(applicationId: string | undefined, name: string): string {
      const remembered = applicationId ? this.metadata.applicationFolders?.[applicationId] : undefined;
      if (remembered && this.root && existsSync(join(this.root, remembered))) return remembered;
      return safeFileStem(name);
   }
   private rememberApplicationFolder(applicationId: string, path: string): void {
      const folder = relative(this.root, dirname(path));
      if (!folder || folder.startsWith("..") || isAbsolute(folder) || folder.includes(sep)) return;
      const remembered = this.metadata.applicationFolders?.[applicationId];
      if (remembered === folder || (remembered && existsSync(join(this.root, remembered)))) return;
      const entries = Object.entries(this.metadata.applicationFolders ?? {}).filter(([id]) => id !== applicationId);
      this.metadata.applicationFolders = Object.fromEntries([...entries.slice(-499), [applicationId, folder]]);
   }
   private async registerKnownRecording(actual: string, source: string, application?: ApplicationArtwork, grouped = false): Promise<Clip> {
      await this.scan();
      let clip = this.clips.find((entry) => normal(entry.path) === normal(actual));
      if (!clip) {
         // A watcher scan may have listed the folder before this save finished, so its snapshot can't prove the file unreadable.
         await this.scan();
         clip = this.clips.find((entry) => normal(entry.path) === normal(actual));
      }
      if (!clip) throw new Error("Saved the clip, but couldn't read it back. It's in your collection folder.");
      this.stored(clip.id).source = source;
      if (application && grouped) this.rememberApplicationFolder(application.id, actual);
      if (application) {
         try {
            const stored = await storeApplicationArtwork(this.root, application);
            if (stored) this.stored(clip.id).application = stored;
         } catch {}
      }
      await this.writeMetadata();
      if (this.scanRunning) await this.scanRunning;
      await this.scan();
      await this.thumbnailNow(clip.id);
      return this.visible(clip.id);
   }
   async createCategory(name: string, color = defaultTagColor, icon = "tag", clipId?: string): Promise<string> {
      if (!this.metadataWritable) throw new Error("Changing tags is locked while collection info is damaged.");
      const cleaned = name.trim();
      if (!cleaned || cleaned.length > 80) throw new Error("Choose a tag name between 1 and 80 characters.");
      if (icon.length > 80) throw new Error("Choose a valid tag icon.");
      if (!/^#[\da-f]{6}$/i.test(color)) throw new Error("Choose a valid tag color.");
      if (this.categories.some((category) => category.name.toLowerCase() === cleaned.toLowerCase())) throw new Error("A tag with that name already exists.");
      const stored = clipId === undefined ? undefined : this.metadata.clips.find((entry) => entry.id === clipId);
      const id = randomUUID();
      this.metadata.categories.push({ id, name: cleaned, color, icon });
      if (stored) {
         stored.categories = [...stored.categories, id];
         stored.editedAt ??= Date.now();
      }
      await this.writeMetadata();
      if (stored)
         this.retag(
            (clip) => clip.id === stored.id,
            () => [...stored.categories]
         );
      else this.notify();
      return id;
   }
   async updateCategory(id: string, name: string, color: string, icon: string): Promise<void> {
      if (!this.metadataWritable) throw new Error("Changing tags is locked while collection info is damaged.");
      const category = this.metadata.categories.find((item) => item.id === id);
      if (!category) throw new Error("That tag no longer exists.");
      const cleaned = name.trim();
      if (!cleaned || cleaned.length > 80 || !/^#[\da-f]{6}$/i.test(color) || icon.length > 80) throw new Error("Choose a valid tag name, color and icon.");
      if (this.categories.some((item) => item.id !== id && item.name.toLowerCase() === cleaned.toLowerCase()))
         throw new Error("A tag with that name already exists.");
      Object.assign(category, { name: cleaned, color, icon });
      await this.writeMetadata();
      this.notify();
   }
   async reorderCategory(id: string, beforeId: string | null): Promise<void> {
      if (!this.metadataWritable) throw new Error("Changing tags is locked while collection info is damaged.");
      const category = this.categories.find((item) => item.id === id);
      if (!category || (beforeId !== null && !this.categories.some((item) => item.id === beforeId))) throw new Error("That tag no longer exists.");
      if (id === beforeId) return;
      const next = this.categories.filter((item) => item.id !== id);
      const index = beforeId === null ? next.length : next.findIndex((item) => item.id === beforeId);
      next.splice(index, 0, category);
      this.metadata.categories = next;
      await this.writeMetadata();
      this.notify();
   }
   async deleteCategory(id: string): Promise<void> {
      if (!this.metadataWritable) throw new Error("Changing tags is locked while collection info is damaged.");
      this.metadata.categories = this.categories.filter((category) => category.id !== id);
      for (const clip of this.metadata.clips) clip.categories = clip.categories.filter((category) => category !== id);
      await this.writeMetadata();
      this.retag(
         (clip) => clip.categories.includes(id),
         (clip) => clip.categories.filter((category) => category !== id)
      );
   }
   async assignCategories(id: string, ids: string[]): Promise<void> {
      if (!this.metadataWritable) throw new Error("Changing tags is locked while collection info is damaged.");
      if (ids.some((category) => !this.categories.some((entry) => entry.id === category))) throw new Error("That tag no longer exists.");
      const stored = this.stored(id);
      stored.categories = [...new Set(ids)];
      stored.editedAt ??= Date.now();
      await this.writeMetadata();
      this.retag(
         (clip) => clip.id === id,
         () => [...stored.categories]
      );
   }
   private retag(affected: (clip: Clip) => boolean, categories: (clip: Clip) => string[]): void {
      if (this.clips.some(affected)) this.clips = this.clips.map((clip) => (affected(clip) ? { ...clip, categories: categories(clip) } : clip));
      this.notify();
   }
   toggleCategory(clipId: string, categoryId: string): Promise<void> {
      const current = this.stored(clipId).categories;
      return this.assignCategories(clipId, current.includes(categoryId) ? current.filter((id) => id !== categoryId) : [...current, categoryId]);
   }

   async filesForDeletion(id: string, shareableId?: string, scope?: "shareables"): Promise<string[]> {
      if (this.pendingJobs.some((job) => job.clipId === id)) throw new Error("Wait for the shareable to finish, or cancel it, before deleting this clip.");
      const stored = this.stored(id);
      const files: StoredFile[] = shareableId
         ? stored.shareables.filter((share) => share.id === shareableId)
         : scope === "shareables"
           ? stored.shareables
           : [stored, ...stored.shareables];
      if (shareableId && !files.length) throw new Error("That shareable no longer exists.");
      const result: string[] = [];
      for (const file of files) {
         const path = await this.resolveFile(file);
         if (path && withinRoot(this.root, path)) result.push(path);
      }
      const kept = stored.untrimmed;
      // The untrimmed recording goes last, so it is only removed once the clip itself is gone.
      if (!shareableId && scope !== "shareables" && kept && !this.metadata.clips.some((clip) => clip !== stored && clip.untrimmed?.file === kept.file)) {
         const path = await this.verifiedUntrimmed(kept);
         if (path) result.push(path);
      }
      return [...new Set(result)];
   }
   async removeDeleted(id: string, paths: string[]): Promise<void> {
      const stored = this.stored(id);
      const deleted = new Set(paths.map((path) => normal(resolve(path))));
      stored.shareables = stored.shareables.filter((share) => !deleted.has(normal(resolve(this.root, share.relativePath))));
      if (deleted.has(normal(resolve(this.root, stored.relativePath))) && !stored.shareables.length)
         this.metadata.clips = this.metadata.clips.filter((clip) => clip.id !== id);
      await this.writeMetadata();
      await this.scan();
   }

   private jobUpdate(job: Job, change: Partial<Job>) {
      Object.assign(job, change);
      this.options.onJob?.({ ...job });
      this.notify();
   }
   async createShareable(id: string, targetMB: number, automatic = false): Promise<void> {
      if (!Number.isFinite(targetMB) || targetMB < 0.1 || targetMB > 10000) throw new Error("Choose a size limit between 0.1 and 10,000 MB.");
      if (!this.metadataWritable) throw new Error("Creating shareables is locked while collection info is damaged.");
      const clip = this.visible(id);
      if (clip.originalMissing) throw new Error("The original is missing. Existing shareables are still available.");
      if (this.pendingJobs.some((job) => job.clipId === id && job.kind === "trim")) throw new Error("Wait for the trim to finish before creating a shareable.");
      const job: Job = { id: randomUUID(), clipId: id, kind: "shareable", state: "queued", progress: 0, message: "Waiting to create shareable" };
      if (automatic) this.automaticJobs.add(job.id);
      else {
         this.stored(id).editedAt ??= Date.now();
         await this.writeMetadata();
      }
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      this.jobs.push(job);
      this.jobUpdate(job, {});
      const operation = this.queue
         .catch(() => undefined)
         .then(async () => {
            const temporaryFiles: string[] = [];
            try {
               if (controller.signal.aborted) throw new Error("Cancelled");
               this.jobUpdate(job, { state: "running", message: "Creating shareable" });
               const original = await this.resolveFile(this.stored(id));
               if (!original) throw new Error("The original video moved or changed. Try again after the library updates.");
               const sharesRoot = join(this.root, "shareables");
               let existing = false;
               try {
                  await stat(sharesRoot);
                  existing = true;
               } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
               }
               if (existing && !(await this.shareablesOwned()))
                  throw new Error(
                     "A shareables folder already exists that AcroClip didn't make. Rename it or choose another collection before creating shareables."
                  );
               await this.safeDirectory(sharesRoot);
               if (!existing)
                  await writeFile(join(sharesRoot, ".acroclip-owner.json"), JSON.stringify({ collectionId: this.metadata.collectionId }), { flag: "wx" });
               const folder = join(sharesRoot, dirname(clip.relativePath));
               await this.safeDirectory(folder);
               const final = join(folder, `${basename(original, extname(original))}-${targetMB}MB-${job.id.slice(0, 8)}.mp4`);
               const temporary = join(folder, `.acroclip-${job.id}.mp4`);
               temporaryFiles.push(temporary);
               await this.encodeShareableFile(original, temporary, targetMB, job.id, controller.signal, (progress, adjusting) =>
                  this.jobUpdate(job, { progress, message: adjusting ? "Adjusting to fit size limit" : "Creating shareable" })
               );
               if (controller.signal.aborted) throw new Error("Cancelled");
               if ((await fileIdentity(original)) !== this.stored(id).identity)
                  throw new Error("The original changed during export. Try creating the shareable again.");
               // Hard-link publication is atomic and cannot overwrite a pre-existing file.
               await publishWithoutOverwrite(temporary, final);
               const identity = await fileIdentity(final);
               const size = (await stat(final)).size;
               this.stored(id).shareables.push({
                  id: job.id,
                  relativePath: relative(this.root, final),
                  absolutePath: final,
                  identity,
                  size,
                  targetMB,
                  createdAt: Date.now(),
                  ...(automatic ? { automatic: true } : {}),
               });
               await this.writeMetadata();
               await this.scan();
               this.jobUpdate(job, { state: "complete", progress: 1, message: "Shareable ready" });
            } catch (error) {
               this.jobUpdate(job, {
                  state: controller.signal.aborted ? "cancelled" : "failed",
                  message: controller.signal.aborted ? "Shareable canceled" : message(error),
               });
            } finally {
               await Promise.all(temporaryFiles.map((path) => rm(path, { force: true }).catch(() => undefined)));
               this.controllers.delete(job.id);
               this.automaticJobs.delete(job.id);
            }
         });
      this.queue = operation;
      await operation;
   }
   private async encodeShareableFile(
      original: string,
      temporary: string,
      targetMB: number,
      name: string,
      signal: AbortSignal,
      onProgress: (progress: number, adjusting: boolean) => void
   ): Promise<void> {
      const passLog = join(this.root, ".acroclip", `pass-${name}`);
      try {
         const info = await probe(original);
         for (let attempt = 0; attempt < 3; attempt++) {
            await encodeShareable(original, temporary, passLog, info, targetMB * Math.pow(0.9, attempt), {
               signal,
               threads: this.options.shareableThreads?.() ?? 2,
               onProgress: (progress) => onProgress(progress, attempt > 0),
            });
            const size = (await stat(temporary)).size;
            const outputInfo = await probe(temporary);
            if (Math.abs(outputInfo.duration - info.duration) > Math.max(0.25, 2 / info.frameRate))
               throw new Error("The shareable came out a different length than the clip.");
            if (outputInfo.tracks.length !== Math.min(1, info.tracks.length)) throw new Error("Couldn't verify the shareable's audio.");
            if (size <= Math.floor(targetMB * 1_000_000)) return;
         }
         throw new Error("The shareable couldn't fit the size limit. Choose a larger limit.");
      } finally {
         await Promise.all([`${passLog}-0.log`, `${passLog}-0.log.mbtree`].map((path) => rm(path, { force: true }).catch(() => undefined)));
      }
   }
   async trimClip(id: string, start: number, end: number, mode: "copy" | "replace"): Promise<TrimResult | null> {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new Error("Choose a part of the clip to keep.");
      if (!this.metadataWritable) throw new Error("Trimming is locked while collection info is damaged.");
      const clip = this.visible(id);
      if (clip.originalMissing) throw new Error("The original is missing. Existing shareables are still available.");
      if (this.pendingJobs.some((job) => job.clipId === id)) throw new Error("Wait for the shareable to finish, or cancel it, before trimming this clip.");
      const job: Job = { id: randomUUID(), clipId: id, kind: "trim", state: "queued", progress: 0, message: "Waiting to trim" };
      this.stored(id).editedAt ??= Date.now();
      await this.writeMetadata();
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      this.jobs.push(job);
      this.jobUpdate(job, {});
      let result: TrimResult | null = null;
      let ranges: { before: TrimRange; after: TrimRange } | undefined;
      const operation = this.queue
         .catch(() => undefined)
         .then(async () => {
            const work = join(this.root, ".acroclip", `trim-${job.id}`);
            let staged: string | undefined;
            const { signal } = controller;
            try {
               signal.throwIfAborted();
               this.jobUpdate(job, { state: "running", message: "Trimming clip" });
               const stored = this.stored(id);
               const original = await this.resolveFile(stored);
               if (!original) throw new Error("The clip moved or changed. Try again after the library updates.");
               const identity = stored.identity;
               const before = stored.untrimmed;
               const untrimmed = before && (await this.verifiedUntrimmed(before));
               const sourcePath = untrimmed ?? original;
               const source = await probeTrimSource(sourcePath, signal);
               staged = join(dirname(original), `.acroclip-trim-${job.id}${extname(original)}`);
               this.activeOutputs.add(normal(staged));
               const frameRate = source.streams.find((stream) => stream.type === "video" && !stream.attachedPicture)?.frameRate || 30;
               const whole = start <= 0.5 / frameRate && end >= source.duration - 0.5 / frameRate;
               let range: TrimRange = { start: 0, end: source.duration };
               let extended = 0;
               if (whole) {
                  if (!untrimmed) throw new Error("Move a handle to choose what to keep.");
                  await publishWithoutOverwrite(untrimmed, staged);
               } else {
                  const [startPackets, endPackets] = await Promise.all([packetsAround(source, start, signal), packetsAround(source, end, signal)]);
                  const plan = planTrim(source, start, end, startPackets, endPackets);
                  if (plan.kind === "unsupported") throw new Error(plan.reason);
                  const size = (await stat(sourcePath)).size;
                  const needed = BigInt(Math.ceil((size * (plan.end - plan.start)) / Math.max(source.duration, 0.001))) + 128n * 1024n * 1024n;
                  const space = await statfs(dirname(original), { bigint: true })
                     .then((value) => value.bavail * value.bsize)
                     .catch(() => undefined);
                  if (space !== undefined && space < needed) throw new Error("Not enough free storage to trim this clip.");
                  await this.safeDirectory(join(this.root, ".acroclip"));
                  await mkdir(work, { recursive: true });
                  await writeTrim(source, plan, staged, work, {
                     signal,
                     onProgress: (progress) => this.jobUpdate(job, { progress, message: progress >= 0.92 ? "Checking trim" : "Trimming clip" }),
                  });
                  range = { start: plan.start, end: plan.end };
                  extended = plan.extended;
               }
               signal.throwIfAborted();
               const output = staged;
               const kept: Untrimmed | undefined = whole
                  ? undefined
                  : {
                       file: before?.file ?? "",
                       identity: untrimmed ? before!.identity : identity,
                       duration: source.duration,
                       ...range,
                       trimmedAt: Date.now(),
                    };
               const clipId = await this.changeFiles(async () => {
                  const current = await this.resolveFile(this.stored(id));
                  if (
                     !current ||
                     normal(current) !== normal(original) ||
                     this.stored(id).identity !== identity ||
                     this.stored(id).untrimmed?.file !== before?.file
                  )
                     throw new Error("The clip changed while trimming. It was kept as it is.");
                  if (mode === "copy") return this.publishTrimCopy(id, original, output, untrimmed ? kept : undefined);
                  await this.swapClipFile(this.stored(id), original, output, { after: kept, create: !untrimmed, release: whole ? before?.file : undefined });
                  return id;
               });
               result = { clipId, restored: whole && mode === "replace", extended };
               if (mode === "replace")
                  ranges = { before: untrimmed && before ? { start: before.start, end: before.end } : { start: 0, end: source.duration }, after: range };
               this.jobUpdate(job, {
                  state: "complete",
                  progress: 1,
                  message: mode === "copy" ? "Trimmed copy saved" : result.restored ? "Full clip restored" : "Clip trimmed",
               });
            } catch (error) {
               this.jobUpdate(job, {
                  state: signal.aborted ? "cancelled" : "failed",
                  message: signal.aborted ? "Trim canceled. The clip is unchanged." : message(error),
               });
            } finally {
               if (staged) {
                  await rm(staged, { force: true }).catch(() => undefined);
                  this.activeOutputs.delete(normal(staged));
               }
               await rm(work, { recursive: true, force: true }).catch(() => undefined);
               this.controllers.delete(job.id);
            }
         });
      this.queue = operation;
      await operation;
      if (ranges) void this.syncShareables(id, ranges.before, ranges.after);
      return result;
   }
   private untrimmedPath(file: string): string {
      return join(this.root, ".acroclip", "untrimmed", file);
   }
   private untrimmedRecord(stored: StoredClip): Pick<Clip, "untrimmed"> {
      const kept = stored.untrimmed;
      return kept ? { untrimmed: { path: this.untrimmedPath(kept.file), duration: kept.duration, start: kept.start, end: kept.end } } : {};
   }
   /** The clip whose untrimmed recording is at `path`, so the viewer may play it while trimming. */
   untrimmedOwner(path: string): string | undefined {
      const target = normal(resolve(path));
      return this.clips.find((clip) => clip.untrimmed && normal(resolve(clip.untrimmed.path)) === target)?.id;
   }
   private untrimmedInUse(file: string): boolean {
      return (
         this.metadata.clips.some((clip) => clip.untrimmed?.file === file) ||
         (this.metadata.swaps ?? []).some((swap) => swap.createdUntrimmed === file || swap.after?.file === file || swap.releasedUntrimmed === file)
      );
   }
   private async verifiedUntrimmed(kept: Untrimmed): Promise<string | undefined> {
      const path = this.untrimmedPath(kept.file);
      try {
         return (await fileIdentity(path)) === kept.identity ? path : undefined;
      } catch (error) {
         if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
         return undefined;
      }
   }
   private async checkUntrimmed(stored: StoredClip): Promise<void> {
      if (!stored.untrimmed) return;
      try {
         if (!(await stat(this.untrimmedPath(stored.untrimmed.file))).isFile()) stored.untrimmed = undefined;
      } catch (error) {
         if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) stored.untrimmed = undefined;
      }
   }
   private async publishTrimBeside(original: string, output: string): Promise<{ destination: string; name: string }> {
      const stem = basename(original, extname(original));
      for (let attempt = 1; attempt <= 99; attempt++) {
         const name = `${stem} (Trim${attempt > 1 ? ` ${attempt}` : ""})`;
         const destination = join(dirname(original), `${name}${extname(original)}`);
         try {
            await publishWithoutOverwrite(output, destination);
            return { destination, name };
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
         }
      }
      throw new Error("Too many trimmed copies of this clip share a name. Rename one and try again.");
   }
   private async publishTrimCopy(id: string, original: string, output: string, untrimmed: Untrimmed | undefined): Promise<string> {
      const stored = this.stored(id);
      const { destination, name } = await this.publishTrimBeside(original, output);
      const now = Date.now();
      const copy: StoredClip = {
         id: randomUUID(),
         relativePath: relative(this.root, destination),
         absolutePath: destination,
         identity: await fileIdentity(destination),
         name,
         source: stored.source,
         ...(stored.application ? { application: { ...stored.application } } : {}),
         createdAt: stored.createdAt,
         categories: [...stored.categories],
         shareables: [],
         viewedAt: now,
         editedAt: now,
         ...(untrimmed ? { untrimmed } : {}),
      };
      this.metadata.clips.push(copy);
      return copy.id;
   }
   /**
    * Puts `staged` in place of the clip's file. A first trim keeps the original in the untrimmed folder,
    * and a restore lets go of it. The journal entry lets the next open finish or undo a swap a crash interrupted.
    */
   private async swapClipFile(
      stored: StoredClip,
      clipPath: string,
      staged: string,
      change: { after: Untrimmed | undefined; create: boolean; release: string | undefined }
   ): Promise<void> {
      const after = change.after && { ...change.after };
      let created: string | undefined;
      if (change.create && after) {
         await this.safeDirectory(join(this.root, ".acroclip", "untrimmed"));
         created = await this.newUntrimmedName(clipPath);
         after.file = created;
      }
      const stale = stored.shareables.filter((share) => !share.stale).map((share) => share.id);
      const swap: Swap = {
         clipId: stored.id,
         clip: relative(this.root, clipPath),
         staged: relative(this.root, staged),
         ...(created ? { createdUntrimmed: created } : {}),
         ...(change.release ? { releasedUntrimmed: change.release } : {}),
         ...(after ? { after } : {}),
         staleShareables: stale,
      };
      for (const share of stored.shareables) if (stale.includes(share.id)) share.stale = true;
      this.metadata.swaps = [...(this.metadata.swaps ?? []), swap];
      await this.writeMetadata();
      try {
         if (created) await keepOriginal(clipPath, this.untrimmedPath(created));
         await replaceFile(staged, clipPath);
      } catch (error) {
         await this.undoSwap(swap);
         await this.writeMetadata();
         const code = (error as NodeJS.ErrnoException).code ?? "";
         throw new Error(
            code === "EXDEV"
               ? "This clip is on a different drive than its collection, so AcroClip can't keep its untrimmed recording. It was kept as it is."
               : ["EPERM", "EBUSY", "EACCES"].includes(code)
                 ? "The clip is open in another app, so it was kept as it is. Close it there, then trim again."
                 : `The clip couldn't be replaced, so it was kept as it is. ${message(error)}`,
            { cause: error }
         );
      }
      await this.finishSwap(swap);
   }
   private async newUntrimmedName(clipPath: string): Promise<string> {
      const stem = basename(clipPath, extname(clipPath)).slice(0, 150);
      for (let stamp = Date.now(); ; stamp++) {
         const name = `${stem} (${stamp})${extname(clipPath)}`;
         if (!this.untrimmedInUse(name) && !(await pathExists(this.untrimmedPath(name)))) return name;
      }
   }
   private async undoSwap(swap: Swap): Promise<void> {
      const clipPath = resolve(this.root, swap.clip);
      if (swap.createdUntrimmed) {
         const kept = this.untrimmedPath(swap.createdUntrimmed);
         if (await pathExists(kept)) {
            if (!(await pathExists(clipPath))) await rename(kept, clipPath);
            else if ((await fileIdentity(kept)) === (await fileIdentity(clipPath))) await rm(kept, { force: true });
         }
      }
      await rm(resolve(this.root, swap.staged), { force: true });
      const stored = this.metadata.clips.find((clip) => clip.id === swap.clipId);
      for (const share of stored?.shareables ?? []) if (swap.staleShareables.includes(share.id)) share.stale = undefined;
      this.metadata.swaps = this.metadata.swaps?.filter((entry) => entry !== swap);
   }
   private async finishSwap(swap: Swap): Promise<void> {
      const stored = this.metadata.clips.find((clip) => clip.id === swap.clipId);
      const clipPath = resolve(this.root, swap.clip);
      if (stored) {
         stored.relativePath = swap.clip;
         stored.absolutePath = clipPath;
         stored.identity = await fileIdentity(clipPath);
         stored.untrimmed = swap.after;
         stored.preview = undefined;
         stored.previewUnavailable = undefined;
      }
      this.metadata.swaps = this.metadata.swaps?.filter((entry) => entry !== swap);
      if (swap.releasedUntrimmed && !this.untrimmedInUse(swap.releasedUntrimmed)) await rm(this.untrimmedPath(swap.releasedUntrimmed), { force: true });
   }
   /** Finishes or undoes swaps a crash interrupted, then drops shareables that were waiting for an update that can no longer happen. */
   private async recoverSwaps(): Promise<void> {
      if (!this.metadataWritable) return;
      const swaps = this.metadata.swaps ?? [];
      const stale = this.metadata.clips.some((clip) => clip.shareables.some((share) => share.stale));
      if (!swaps.length && !stale) return;
      for (const swap of [...swaps]) {
         try {
            if (!safeRelative(swap.clip) || !safeRelative(swap.staged)) this.metadata.swaps = this.metadata.swaps?.filter((entry) => entry !== swap);
            else if (await pathExists(resolve(this.root, swap.staged))) await this.undoSwap(swap);
            else await this.finishSwap(swap);
         } catch (error) {
            this.warn(`Couldn't finish an interrupted trim: ${message(error)}`, "log");
         }
      }
      for (const clip of this.metadata.clips) {
         if (!clip.shareables.some((share) => share.stale)) continue;
         for (const share of clip.shareables.filter((entry) => entry.stale && safeRelative(entry.relativePath)))
            await rm(resolve(this.root, share.relativePath), { force: true }).catch(() => undefined);
         clip.shareables = clip.shareables.filter((share) => !share.stale);
      }
      await this.writeMetadata();
   }
   /** Brings a clip's shareables up to its new trim: a cut when the new range fits inside the old one, otherwise a new encode. */
   private syncShareables(id: string, before: TrimRange, after: TrimRange): Promise<void> {
      if (!this.metadata.clips.find((clip) => clip.id === id)?.shareables.some((share) => share.stale)) return Promise.resolve();
      const job: Job = { id: randomUUID(), clipId: id, kind: "shareable", update: true, state: "queued", progress: 0, message: "Waiting to update shareables" };
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      this.jobs.push(job);
      this.jobUpdate(job, {});
      const operation = this.queue
         .catch(() => undefined)
         .then(async () => {
            const { signal } = controller;
            const work = join(this.root, ".acroclip", `sync-${job.id}`);
            const temporaryFiles: string[] = [];
            try {
               this.jobUpdate(job, { state: "running", message: "Updating shareables" });
               const stale = this.stored(id).shareables.filter((share) => share.stale);
               const same = Math.abs(after.start - before.start) < 0.001 && Math.abs(after.end - before.end) < 0.001;
               const inside = after.start >= before.start - 0.001 && after.end <= before.end + 0.001;
               for (const [index, share] of stale.entries()) {
                  signal.throwIfAborted();
                  const progress = (fraction: number, text = "Updating shareables") =>
                     this.jobUpdate(job, { progress: Math.min(0.99, (index + fraction) / stale.length), message: text });
                  const path = await this.resolveFile(share);
                  if (!path) throw new Error("A shareable moved or changed while the clip was trimmed.");
                  const temporary = join(dirname(path), `.acroclip-${job.id}-${index}.mp4`);
                  temporaryFiles.push(temporary);
                  let ready = same;
                  if (!ready && inside)
                     ready = await this.cutShareable(
                        path,
                        temporary,
                        share.targetMB,
                        after.start - before.start,
                        after.end - before.start,
                        work,
                        signal,
                        progress
                     ).catch((error: unknown) => {
                        if (signal.aborted) throw error;
                        this.warn(`Encoding a shareable again instead of cutting it: ${message(error)}`, "log");
                        return false;
                     });
                  if (!ready) {
                     await rm(temporary, { force: true });
                     const original = await this.resolveFile(this.stored(id));
                     if (!original) throw new Error("The clip moved or changed. Create the shareable again.");
                     await this.encodeShareableFile(original, temporary, share.targetMB, `${job.id}-${index}`, signal, (fraction, adjusting) =>
                        progress(fraction, adjusting ? "Adjusting to fit size limit" : "Updating shareables")
                     );
                  }
                  await this.changeFiles(async () => {
                     const current = this.stored(id).shareables.find((entry) => entry.id === share.id);
                     if (!current?.stale) return;
                     if (!same) await replaceFile(temporary, path);
                     current.identity = await fileIdentity(path);
                     current.size = (await stat(path)).size;
                     current.relativePath = relative(this.root, path);
                     current.absolutePath = path;
                     current.stamp = undefined;
                     current.stale = undefined;
                  });
               }
               this.jobUpdate(job, { state: "complete", progress: 1, message: "Shareables updated" });
            } catch (error) {
               await this.dropStaleShareables(id).catch((failure: unknown) => this.warn(`Couldn't remove outdated shareables: ${message(failure)}`, "log"));
               this.jobUpdate(job, {
                  state: signal.aborted ? "cancelled" : "failed",
                  message: signal.aborted
                     ? "Shareable update canceled. Create it again to share the trim."
                     : `Couldn't update the shareable. ${message(error)}`,
               });
            } finally {
               await Promise.all(temporaryFiles.map((path) => rm(path, { force: true }).catch(() => undefined)));
               await rm(work, { recursive: true, force: true }).catch(() => undefined);
               this.controllers.delete(job.id);
            }
         });
      this.queue = operation;
      return operation;
   }
   private async cutShareable(
      path: string,
      output: string,
      targetMB: number,
      start: number,
      end: number,
      work: string,
      signal: AbortSignal,
      onProgress: (fraction: number) => void
   ): Promise<boolean> {
      const source = await probeTrimSource(path, signal);
      const [startPackets, endPackets] = await Promise.all([packetsAround(source, start, signal), packetsAround(source, end, signal)]);
      const plan = planTrim(source, start, end, startPackets, endPackets);
      if (plan.kind !== "cut" || plan.extended > 0.001) return false;
      await mkdir(work, { recursive: true });
      await writeTrim(source, plan, output, work, { signal, onProgress, maxBitrate: (targetMB * 8_000_000) / Math.max(0.1, plan.end - plan.start) });
      return (await stat(output)).size <= Math.floor(targetMB * 1_000_000);
   }
   private async dropStaleShareables(id: string): Promise<void> {
      const stored = this.metadata.clips.find((clip) => clip.id === id);
      if (!stored?.shareables.some((share) => share.stale)) return;
      await this.changeFiles(async () => {
         for (const share of stored.shareables.filter((entry) => entry.stale)) {
            const path = await this.resolveFile(share);
            if (path) await rm(path, { force: true });
         }
         stored.shareables = stored.shareables.filter((share) => !share.stale);
      });
   }
   /** Removes untrimmed recordings and shareables nobody used for `days`, and untrimmed files no clip needs. */
   async cleanUp(days: number | null, now = Date.now()): Promise<void> {
      if (days === null || !this.root || !this.scanned || this.opening || !this.metadataWritable || this.pendingJobs.length) return;
      const cutoff = now - days * 86_400_000;
      const directory = join(this.root, ".acroclip", "untrimmed");
      const visible = new Map(this.clips.map((clip) => [clip.id, clip]));
      const expiredShare = (stored: StoredClip, share: StoredClip["shareables"][number]) => {
         const clip = visible.get(stored.id);
         return !!clip && !clip.originalMissing && !clip.availability && !share.stale && (share.usedAt ?? share.createdAt) < cutoff;
      };
      const orphans = async () =>
         (await readdir(directory).catch(() => [] as string[])).filter((name) => {
            const made = Number(/\((\d{13})\)\.[^.]+$/.exec(name)?.[1]);
            return !this.untrimmedInUse(name) && Number.isFinite(made) && made < cutoff;
         });
      const due =
         this.metadata.clips.some(
            (stored) => (stored.untrimmed && stored.untrimmed.trimmedAt < cutoff) || stored.shareables.some((share) => expiredShare(stored, share))
         ) || (await orphans()).length > 0;
      if (!due) return;
      await this.changeFiles(async () => {
         for (const stored of this.metadata.clips) {
            if (stored.untrimmed && stored.untrimmed.trimmedAt < cutoff) stored.untrimmed = undefined;
            for (const share of stored.shareables.filter((entry) => expiredShare(stored, entry))) {
               const path = await this.resolveFile(share);
               if (path) await rm(path, { force: true });
               stored.shareables = stored.shareables.filter((entry) => entry !== share);
            }
         }
         for (const name of await orphans()) await rm(join(directory, name), { force: true });
      });
   }
   automaticJob(jobId: string): boolean {
      return this.automaticJobs.has(jobId);
   }
   automaticShareable(clipId: string, shareableId: string): boolean {
      return !!this.metadata.clips.find((clip) => clip.id === clipId)?.shareables.find((share) => share.id === shareableId)?.automatic;
   }
   cancelJob(id: string): void {
      this.controllers.get(id)?.abort();
   }
   async cancelAutomaticShareables(clipId: string): Promise<boolean> {
      const pending = () => this.pendingJobs.filter((job) => job.clipId === clipId && this.automaticJobs.has(job.id));
      const cancelled = pending().length > 0;
      for (const job of pending()) this.cancelJob(job.id);
      while (pending().length) await this.queue.catch(() => undefined);
      return cancelled;
   }

   private async mark(id: string, field: "viewedAt" | "editedAt" | "sharedAt"): Promise<void> {
      if (!this.metadataWritable) return;
      const stored = this.metadata.clips.find((clip) => clip.id === id);
      if (!stored || stored[field] !== undefined) return;
      stored[field] = Date.now();
      await this.writeMetadata();
      if (field === "viewedAt") {
         this.clips = this.clips.map((clip) => (clip.id === id ? { ...clip, watched: true } : clip));
         this.notify();
      }
   }
   markViewed(id: string): Promise<void> {
      return this.mark(id, "viewedAt");
   }
   async markShared(path: string): Promise<void> {
      const target = normal(resolve(path));
      const share = this.metadata.clips
         .flatMap((clip) => clip.shareables)
         .find((entry) => safeRelative(entry.relativePath) && normal(resolve(this.root, entry.relativePath)) === target);
      if (share && this.metadataWritable) {
         share.usedAt = Date.now();
         await this.writeMetadata();
      }
      const clip = this.clips.find((entry) => normal(entry.path) === target || entry.shareables.some((share) => normal(share.path) === target));
      if (clip) await this.mark(clip.id, "sharedAt");
   }
   untouched(id: string): boolean {
      const stored = this.metadata.clips.find((clip) => clip.id === id);
      return (
         !!stored &&
         stored.viewedAt === undefined &&
         stored.editedAt === undefined &&
         stored.sharedAt === undefined &&
         stored.shareables.every((share) => share.automatic === true) &&
         !this.pendingJobs.some((job) => job.clipId === id && !this.automaticJobs.has(job.id))
      );
   }

   // Write and verify the merge before changing anything; if either clip changes meanwhile, keep both.
   async mergeRecordings(olderId: string, newerId: string, trash: (path: string) => Promise<void>): Promise<MergeOutcome> {
      this.merging.add(olderId).add(newerId);
      try {
         return await this.mergeUnlocked(olderId, newerId, trash);
      } catch (error) {
         return { merged: false, reason: message(error) };
      } finally {
         this.merging.delete(olderId);
         this.merging.delete(newerId);
      }
   }
   private async mergeUnlocked(olderId: string, newerId: string, trash: (path: string) => Promise<void>): Promise<MergeOutcome> {
      const refuse = (reason: string): MergeOutcome => ({ merged: false, reason });
      if (!this.metadataWritable) return refuse("Collection info is damaged.");
      const usable = () => this.untouched(olderId) && this.untouched(newerId) && !this.pendingJobs.some((job) => [olderId, newerId].includes(job.clipId));
      if (!usable()) return refuse(this.touchedReason([olderId, newerId]));
      const older = this.metadata.clips.find((clip) => clip.id === olderId),
         newer = this.metadata.clips.find((clip) => clip.id === newerId);
      if (!older || !newer) return refuse("A clip is no longer in the collection.");
      const [olderPath, newerPath] = [await this.resolveFile(older), await this.resolveFile(newer)];
      if (!olderPath || !newerPath) return refuse("A clip moved or changed.");
      if (extname(olderPath).toLowerCase() !== extname(newerPath).toLowerCase()) return refuse("The clips use different file types.");
      const needed = BigInt((await stat(olderPath)).size + (await stat(newerPath)).size) + 256n * 1024n * 1024n;
      const space = await statfs(dirname(newerPath), { bigint: true })
         .then((value) => value.bavail * value.bsize)
         .catch(() => undefined);
      if (space !== undefined && space < needed) return refuse("Not enough free storage to merge.");
      const id = randomUUID();
      const temporary = join(dirname(newerPath), `.acroclip-merge-${id}${extname(newerPath)}`);
      this.activeOutputs.add(normal(temporary));
      try {
         let result: MergeResult;
         try {
            await this.safeDirectory(join(this.root, ".acroclip"));
            result = await mergeClips(olderPath, newerPath, temporary, join(this.root, ".acroclip", `merge-${id}.ffconcat`));
         } catch (error) {
            return refuse(message(error));
         }
         const identity = result.kind === "merged" ? await fileIdentity(temporary) : undefined;
         // Antivirus, indexing or a player often holds a just-written file for a while.
         for (let attempt = 1; ; attempt++) {
            const outcome = await this.changeFiles(async (): Promise<MergeOutcome | { previousKept: boolean } | { busy: string }> => {
               const [olderNow, newerNow] = [await this.resolveFile(this.stored(olderId)), await this.resolveFile(this.stored(newerId))];
               if (!usable()) return refuse(`${this.touchedReason([olderId, newerId])} during the merge`);
               if (!olderNow || !newerNow || normal(olderNow) !== normal(olderPath) || normal(newerNow) !== normal(newerPath))
                  return refuse("A clip moved or changed during the merge.");
               const stored = this.stored(newerId);
               if (identity) {
                  try {
                     await rename(temporary, newerPath);
                  } catch (error) {
                     const code = (error as NodeJS.ErrnoException).code ?? "";
                     if (["EPERM", "EBUSY", "EACCES"].includes(code)) return { busy: message(error) };
                     return refuse(`The newer clip couldn't be replaced: ${message(error)}`);
                  }
                  stored.identity = identity;
                  stored.preview = undefined;
                  stored.previewUnavailable = undefined;
               }
               const previous = this.stored(olderId);
               stored.mergedFrom = (previous.mergedFrom ?? 1) + (stored.mergedFrom ?? 1);
               // Never fall back to deleting: a clip that can't go to the trash stays where it is.
               const files = [olderPath];
               for (const share of previous.shareables) {
                  const path = await this.resolveFile(share).catch(() => undefined);
                  if (path && withinRoot(this.root, path)) files.push(path);
               }
               const trashed = new Set<string>();
               for (const file of files) {
                  try {
                     await trash(file);
                     trashed.add(normal(resolve(file)));
                  } catch {
                     if (file === olderPath) break;
                  }
               }
               previous.shareables = previous.shareables.filter((share) => !trashed.has(normal(resolve(this.root, share.relativePath))));
               const previousKept = !trashed.has(normal(resolve(olderPath)));
               if (!previousKept && !previous.shareables.length) this.metadata.clips = this.metadata.clips.filter((clip) => clip.id !== olderId);
               return { previousKept };
            }).catch((error: unknown): MergeOutcome | { previousKept: boolean } => {
               // The replace is the step that commits. A failure after it, like a metadata write, still merged.
               if (identity && this.metadata.clips.some((clip) => clip.id === newerId && clip.identity === identity)) return { previousKept: true };
               return refuse(message(error));
            });
            if ("busy" in outcome) {
               if (attempt >= 20) return refuse(`The newer clip is in use: ${outcome.busy}`);
               await new Promise((resolve) => setTimeout(resolve, 1000));
               continue;
            }
            if ("merged" in outcome) return outcome;
            const clip = this.clips.find((entry) => entry.id === newerId);
            return { merged: true, duration: clip?.duration || result.duration, size: clip?.size ?? 0, previousKept: outcome.previousKept };
         }
      } finally {
         this.activeOutputs.delete(normal(temporary));
         await rm(temporary, { force: true }).catch(() => undefined);
      }
   }
   private touchedReason(ids: string[]): string {
      for (const id of ids) {
         const stored = this.metadata.clips.find((clip) => clip.id === id);
         if (!stored) return "A clip is no longer in the collection";
         if (stored.viewedAt !== undefined) return "A clip was opened";
         if (stored.editedAt !== undefined) return "A clip was changed";
         if (stored.sharedAt !== undefined) return "A clip was shared";
         if (stored.shareables.some((share) => share.automatic !== true)) return "A clip has a shareable";
      }
      return "A clip is still exporting";
   }

   async playback(path: string, track?: number | number[], signal?: AbortSignal, options: { compatible?: boolean | undefined } = {}): Promise<string> {
      const lifetime = this.playbackLifetime.signal;
      const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
      const root = this.root;
      const actual = await realpath(path);
      if (root !== this.root || !withinRoot(root, actual)) throw new Error("The video is outside the current collection.");
      const key = normal(actual);
      const allowed = this.clips.some(
         (clip) =>
            normal(clip.path) === key ||
            clip.shareables.some((share) => normal(share.path) === key) ||
            (!!clip.untrimmed && normal(resolve(clip.untrimmed.path)) === key)
      );
      if (!allowed) throw new Error("That video isn't part of this collection.");
      const scanned = this.cache.get(actual);
      const info = scanned && scanned.stamp === fileStamp(await stat(actual, { bigint: true })) ? scanned.info : undefined;
      const directory = async () => {
         const folder = join(root, ".acroclip", "playback");
         await this.safeDirectory(folder);
         return folder;
      };
      const result = await this.playbackCache
         .prepare(actual, directory, track, { signal: operation, compatible: options.compatible === true, ...(info ? { info } : {}) })
         .catch((error: unknown) => {
            const text = message(error);
            if (operation.aborted || /^(The |That |Choose |Cancelled$|ff(mpeg|probe) is missing)/.test(text)) throw error;
            this.warn(`Playback preparation failed for ${basename(actual)}: ${text}`, "log");
            throw new Error("This video couldn't be prepared for playback. It may be damaged or use a format AcroClip can't convert.", { cause: error });
         });
      if (root !== this.root) throw new Error("The collection changed while preparing playback.");
      return this.url(result);
   }
}
