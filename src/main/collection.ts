import { spawn } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultTagColor } from "../shared/palette";
import type { ApplicationArtwork, CaptureDetails, Category, Clip, FolderContents, Job, TrimResult } from "../shared/types";
import { storeApplicationArtwork } from "./application-icons";
import { ClipTrims } from "./clip-trims";
import { ClipApplications, applicationFolder, rememberApplicationFolder } from "./collection-applications";
import { CollectionEdits } from "./collection-edits";
import { CollectionFiles, withinRoot } from "./collection-files";
import { JobRunner, Shareables } from "./collection-jobs";
import { mergeRecordings } from "./collection-merge";
import type { MergeOutcome } from "./collection-merge";
import { MetadataStore } from "./collection-metadata";
import { ClipPreviews } from "./collection-previews";
import type { KeyframeStrip } from "./collection-previews";
import { cachedClip, collectionStamp, scanCollection } from "./collection-scan";
import type { Discovery } from "./collection-scan";
import { errorMessage as message, normal, safeRelative } from "./file-ops";
import { PlaybackCache } from "./playback";

export { withinRoot };
export type { MergeOutcome, KeyframeStrip };

// Windows hides the metadata folder, since tidying would otherwise delete the tags in it.
function hideFolder(path: string): void {
   if (process.platform !== "win32") return;
   spawn("attrib", ["+h", path], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
}

export interface CollectionOptions {
   applications?: () => ApplicationArtwork[];
   beforeFolderChange?: () => void;
   onChange?: () => void;
   onJob?: (job: Job) => void;
   onWarning?: (message: string, level: "log" | "warning" | "error") => void;
   onLog?: (message: string) => void;
   mediaUrl?: (path: string) => string;
   scanConcurrency?: () => number;
   thumbnailConcurrency?: () => number;
   shareableThreads?: () => number;
   backgroundStrips?: boolean;
   /** The capture setup now, stored once as a guess on AcroClip's own clips that predate capture details. */
   assumeCapture?: () => CaptureDetails | undefined;
}

/**
 * The open collection folder and its clips. It keeps the window's view of the clips, and runs every change to files
 * one at a time through `changeFiles`, so scans never see a change halfway.
 */
export class CollectionService {
   phase: "loading" | "refreshing" | "ready" | "error" = "loading";
   scanError = "";
   discovery: Discovery | undefined;
   clips: Clip[] = [];
   folders: string[] = [];
   warnings: string[] = [];
   private readonly options: CollectionOptions;
   private readonly files = new CollectionFiles((text) => this.warn(text));
   private readonly store = new MetadataStore((directory) => this.files.safeDirectory(directory));
   private readonly runner = new JobRunner((job) => {
      this.options.onJob?.(job);
      this.notify();
   });
   private readonly applications = new ClipApplications();
   private readonly previews: ClipPreviews;
   private readonly shareables: Shareables;
   private readonly trims: ClipTrims;
   private readonly edits: CollectionEdits;
   private readonly playbackCache = new PlaybackCache();
   private playbackLifetime = new AbortController();
   private scanned = false;
   private opening = false;
   private scanRunning: Promise<Clip[]> | undefined;
   private refreshRunning: Promise<Clip[]> | undefined;
   private scanRetryNeeded = false;
   private changeStamp: string | undefined;
   private fileChanges: Promise<void> = Promise.resolve();
   private fileMutation: Promise<void> | undefined;
   private registeringSources = new Map<string, string>();
   private activeOutputs = new Set<string>();
   private merging = new Set<string>();
   private trimming = new Set<string>();

   constructor(options: CollectionOptions = {}) {
      this.options = options;
      this.previews = new ClipPreviews({
         files: this.files,
         metadata: () => this.store.data,
         clips: () => this.clips,
         updateClips: (update) => this.updateClips(update),
         ready: () => this.phase === "ready" && !this.scanRetryNeeded,
         merging: this.merging,
         url: (path) => this.url(path),
         warn: (text, level) => this.warn(text, level),
         thumbnailConcurrency: options.thumbnailConcurrency,
         background: options.backgroundStrips === true,
      });
      this.shareables = new Shareables({
         files: this.files,
         store: this.store,
         jobs: this.runner,
         threads: () => this.options.shareableThreads?.() ?? 2,
         scan: () => this.scan(),
      });
      this.trims = new ClipTrims({
         root: () => this.root,
         metadata: () => this.store.data,
         clips: () => this.clips,
         metadataWritable: () => this.store.writable,
         idle: () => !!this.root && this.scanned && !this.opening && this.store.writable && !this.pendingJobs.length,
         stored: (id) => this.store.stored(id),
         visible: (id) => this.visible(id),
         resolveFile: (file) => this.files.resolve(file),
         changeFiles: (action) => this.changeFiles(action),
         writeMetadata: () => this.store.write(),
         safeDirectory: (path) => this.files.safeDirectory(path),
         warn: (text, level) => this.warn(text, level),
         log: (text) => this.options.onLog?.(text),
         runJob: (spec, work) => this.runner.run(spec, work),
         encodeShareable: (...args) => this.shareables.encode(...args),
         claimOutput: (path) => this.claimOutput(path),
      });
      this.edits = new CollectionEdits({
         files: this.files,
         store: this.store,
         jobs: this.runner,
         trims: this.trims,
         changeFiles: (action) => this.changeFiles(action),
         beforeFolderChange: options.beforeFolderChange,
      });
   }

   get root(): string {
      return this.files.root;
   }
   get categories(): Category[] {
      return this.store.data.categories;
   }
   get jobs(): Job[] {
      return this.runner.jobs;
   }
   get pendingJobs(): Job[] {
      return this.runner.pending;
   }
   get applicationIcons(): Record<string, string> {
      return this.applications.icons;
   }

   private notify(): void {
      this.options.onChange?.();
   }
   private updateClips(update: (clips: Clip[]) => Clip[]): void {
      const clips = update(this.clips);
      if (clips === this.clips) return;
      this.clips = clips;
      this.notify();
   }
   private warn(text: string, level: "log" | "warning" | "error" = "warning"): void {
      if (this.warnings.includes(text)) return;
      this.warnings.push(text);
      this.options.onWarning?.(text, level);
   }
   private url(path: string): string {
      return this.options.mediaUrl?.(path) ?? pathToFileURL(path).href;
   }
   private visible(id: string): Clip {
      const clip = this.clips.find((entry) => entry.id === id);
      if (!clip) throw new Error("This video is missing.");
      return clip;
   }
   private claimOutput(path: string): () => void {
      const key = normal(path);
      this.activeOutputs.add(key);
      return () => this.activeOutputs.delete(key);
   }
   private requireWritable(action: string): void {
      if (!this.store.writable) throw new Error(`${action} is locked while collection info is damaged.`);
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
      await this.store.settled();
      await mkdir(resolve(root), { recursive: true });
      const nextRoot = await realpath(resolve(root));
      this.playbackLifetime.abort();
      this.playbackLifetime = new AbortController();
      this.store.reset();
      this.files.reset(nextRoot, this.store.data);
      await this.files.safeDirectory(join(nextRoot, ".acroclip"));
      hideFolder(join(nextRoot, ".acroclip"));
      this.playbackCache.cancelAll();
      await this.previews.reset();
      this.warnings = [];
      this.clips = [];
      this.folders = [];
      this.applications.reset();
      this.scanned = false;
      this.changeStamp = undefined;
      this.discovery = undefined;
      this.phase = "loading";
      this.scanError = "";
      this.notify();
      const loaded = await this.store.load(join(nextRoot, ".acroclip", "collection.json"));
      if (loaded === "restored") this.warn("Collection info was restored from its backup. Recent tag or shareable changes may be missing.");
      if (loaded === "damaged")
         this.warn("Collection info is damaged. Your videos still play, but tags and shareables are locked so the backup stays intact.", "error");
      await this.trims.recover().catch((error: unknown) => this.warn(`Couldn't check for interrupted trims: ${message(error)}`, "log"));
      this.files.reset(nextRoot, this.store.data);
      this.clips = (await this.previews.index(false))
         ? this.store.data.clips.flatMap((stored) => cachedClip(stored, this.files, this.store.data, this.previews, this.trims, (path) => this.url(path)) ?? [])
         : [];
      await this.applications.load(nextRoot, this.store.data, new Set(this.clips.map((clip) => clip.id)));
      this.notify();
      await this.scan();
      void this.playbackCache.prune(join(nextRoot, ".acroclip", "playback"));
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
      await this.previews.clear();
      for (const folder of ["thumbnails", "playback"]) await rm(join(root, ".acroclip", folder), { recursive: true, force: true });
      await this.open(root);
   }
   async statsDirectory(root: string): Promise<string> {
      if (root !== this.root) throw new Error("The collection changed before stats were written.");
      const directory = join(root, ".acroclip", "stats");
      await this.files.safeDirectory(directory);
      return directory;
   }

   refresh(): Promise<Clip[]> {
      if (this.scanRunning) return this.scanRunning;
      if (this.refreshRunning) return this.refreshRunning;
      if (this.opening || !this.root) return Promise.resolve(this.clips);
      this.refreshRunning = (async () => {
         try {
            const [stamp, metadataCurrent] = await Promise.all([collectionStamp(this.files, this.store.data), this.store.current()]);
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
               this.previews.scheduleFill();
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
   private async scanWithStamp(): Promise<Clip[]> {
      // Snapshot before scanning, so edits during a scan trigger the next poll instead of being missed.
      const stamp = await collectionStamp(this.files, this.store.data);
      const clips = await this.scanCollection();
      this.changeStamp = this.scanRetryNeeded ? undefined : stamp;
      return clips;
   }
   private async scanCollection(): Promise<Clip[]> {
      const root = this.root;
      if (!root) return [];
      this.scanRetryNeeded = false;
      const result = await scanCollection({
         files: this.files,
         metadata: this.store.data,
         previews: this.previews,
         trims: this.trims,
         prior: this.clips,
         first: !this.scanned,
         activeOutputs: this.activeOutputs,
         recordingSource: (path) => this.registeringSources.get(normal(path)),
         assumeCapture: this.options.assumeCapture,
         concurrency: () => this.options.scanConcurrency?.() ?? 1,
         url: (path) => this.url(path),
         warn: (text, level) => this.warn(text, level),
         discovered: (discovery, folders) => {
            this.discovery = discovery;
            this.folders = folders;
            this.notify();
         },
         progress: (clips) => {
            this.clips = clips;
            this.notify();
         },
      });
      this.scanRetryNeeded = result.retry;
      await this.applications.load(root, this.store.data, new Set(result.clips.map((clip) => clip.id)));
      this.folders = result.folders;
      this.clips = result.clips;
      if (this.store.writable) await this.store.write();
      this.notify();
      return this.clips;
   }

   /** Resolves once every queued file change has finished. */
   finishFileChanges(): Promise<void> {
      return this.fileChanges;
   }
   private changeFiles<T>(action: () => Promise<T>): Promise<T> {
      const root = this.root;
      const result = this.fileChanges.then(async () => {
         if (root !== this.root || this.opening || !this.scanned) throw new Error("Wait for the collection to finish opening.");
         this.requireWritable("Changing files");
         if (this.scanRunning) await this.scanRunning;
         await this.previews.pause();
         let release!: () => void;
         this.fileMutation = new Promise<void>((resolve) => {
            release = resolve;
         });
         try {
            const value = await action();
            await this.store.write();
            return value;
         } finally {
            this.fileMutation = undefined;
            release();
            this.previews.resume();
            await this.scan();
         }
      });
      this.fileChanges = result.then(
         () => undefined,
         () => undefined
      );
      return result;
   }

   createFolder(parent: string, name: string): Promise<string> {
      return this.edits.createFolder(parent, name);
   }
   renameFolder(path: string, name: string): Promise<string> {
      return this.edits.relocateFolder(path, undefined, name);
   }
   moveFolder(path: string, destination: string, fingerprint?: string): Promise<string> {
      return this.edits.relocateFolder(path, destination, undefined, fingerprint);
   }
   inspectFolder(path: string): Promise<FolderContents> {
      return this.edits.inspectFolder(path);
   }
   trashFolder(path: string, fingerprint: string, trash: (path: string) => Promise<void>): Promise<void> {
      return this.edits.trashFolder(path, fingerprint, trash);
   }
   moveClip(id: string, destination: string): Promise<boolean> {
      return this.edits.moveClip(id, destination);
   }
   rename(id: string, name: string): Promise<void> {
      return this.edits.renameClip(id, name);
   }
   filesForDeletion(id: string, shareableId?: string, scope?: "shareables"): Promise<string[]> {
      return this.edits.filesForDeletion(id, shareableId, scope);
   }
   async removeDeleted(id: string, paths: string[]): Promise<void> {
      this.edits.removeDeleted(id, paths);
      await this.store.write();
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
   private async registerKnownRecording(actual: string, source: string, application?: ApplicationArtwork, grouped = false): Promise<Clip> {
      const find = () => this.clips.find((entry) => normal(entry.path) === normal(actual));
      await this.scan();
      // A watcher scan may have listed the folder before this save finished, so its snapshot can't prove the file unreadable.
      let clip = find();
      if (!clip) {
         await this.scan();
         clip = find();
      }
      if (!clip) throw new Error("Saved the clip, but couldn't read it back. It's in your collection folder.");
      const stored = this.store.stored(clip.id);
      stored.source = source;
      if (application && grouped) rememberApplicationFolder(this.root, this.store.data, application.id, actual);
      if (application) {
         try {
            const artwork = await storeApplicationArtwork(this.root, application);
            if (artwork) stored.application = artwork;
         } catch {}
      }
      await this.store.write();
      if (this.scanRunning) await this.scanRunning;
      await this.scan();
      await this.previews.thumbnailNow(clip.id);
      return this.visible(clip.id);
   }
   applicationFolder(applicationId: string | undefined, name: string): string {
      return applicationFolder(this.root, this.store.data, applicationId, name);
   }
   async enrichApplications(artworks: ApplicationArtwork[]): Promise<void> {
      if (this.opening || !this.scanned || !this.store.writable) return;
      await this.fileChanges;
      if (this.scanRunning) await this.scanRunning;
      const changed = await this.applications.enrich(
         () => this.root,
         this.store.data,
         artworks,
         (update) => {
            this.clips = update(this.clips);
         }
      );
      if (!changed) return;
      await this.store.write();
      this.notify();
   }

   async createCategory(name: string, color = defaultTagColor, icon = "tag", clipId?: string): Promise<string> {
      this.requireWritable("Changing tags");
      const stored = clipId === undefined ? undefined : this.store.find(clipId);
      const id = this.store.createCategory(name, color, icon, stored);
      await this.store.write();
      if (stored) this.retag(stored.id);
      else this.notify();
      return id;
   }
   async updateCategory(id: string, name: string, color: string, icon: string): Promise<void> {
      this.requireWritable("Changing tags");
      this.store.updateCategory(id, name, color, icon);
      await this.store.write();
      this.notify();
   }
   async reorderCategory(id: string, beforeId: string | null): Promise<void> {
      this.requireWritable("Changing tags");
      if (!this.store.reorderCategory(id, beforeId)) return;
      await this.store.write();
      this.notify();
   }
   async deleteCategory(id: string): Promise<void> {
      this.requireWritable("Changing tags");
      this.store.deleteCategory(id);
      await this.store.write();
      this.retag();
   }
   async assignCategories(id: string, ids: string[]): Promise<void> {
      this.requireWritable("Changing tags");
      this.store.assignCategories(this.store.stored(id), ids);
      await this.store.write();
      this.retag(id);
   }
   toggleCategory(clipId: string, categoryId: string): Promise<void> {
      const current = this.store.stored(clipId).categories;
      return this.assignCategories(clipId, current.includes(categoryId) ? current.filter((id) => id !== categoryId) : [...current, categoryId]);
   }
   /** Shows the stored tags on the clip `id`, or on every clip. */
   private retag(id?: string): void {
      const stored = id === undefined ? this.store.data.clips : this.store.data.clips.filter((clip) => clip.id === id);
      const tags = new Map(stored.map((clip) => [clip.id, clip.categories]));
      this.clips = this.clips.map((clip) => {
         const categories = tags.get(clip.id);
         const same = !categories || (categories.length === clip.categories.length && categories.every((tag, index) => clip.categories[index] === tag));
         return same ? clip : { ...clip, categories: [...categories] };
      });
      this.notify();
   }

   async createShareable(id: string, targetMB: number, automatic = false): Promise<void> {
      if (!Number.isFinite(targetMB) || targetMB < 0.1 || targetMB > 10000) throw new Error("Choose a size limit between 0.1 and 10,000 MB.");
      this.requireWritable("Creating shareables");
      const clip = this.visible(id);
      if (clip.originalMissing) throw new Error("The original is missing. Existing shareables are still available.");
      if (!automatic) {
         this.store.stored(id).editedAt ??= Date.now();
         await this.store.write();
      }
      await this.shareables.create(id, clip.relativePath, targetMB, automatic);
   }
   automaticShareable(clipId: string, shareableId: string): boolean {
      return !!this.store.find(clipId)?.shareables.find((share) => share.id === shareableId)?.automatic;
   }
   cancelJob(id: string): void {
      this.runner.cancel(id);
   }
   async cancelAutomaticShareables(clipId: string): Promise<boolean> {
      const pending = () => this.pendingJobs.filter((job) => job.clipId === clipId && this.shareables.isAutomatic(job.id));
      const cancelled = pending().length > 0;
      for (const job of pending()) this.cancelJob(job.id);
      while (pending().length) await this.runner.current();
      return cancelled;
   }
   jobsSettled(): Promise<void> {
      return this.runner.settled();
   }

   async trimClip(id: string, start: number, end: number, mode: "copy" | "replace"): Promise<TrimResult | null> {
      // Each trim is planned on the files as they were when it was asked for, so a second one can't queue behind it.
      if (this.trimming.has(id)) throw new Error("This clip is already being trimmed.");
      this.trimming.add(id);
      try {
         return await this.trims.trim(id, start, end, mode);
      } finally {
         this.trimming.delete(id);
      }
   }
   /** The clip whose untrimmed recording is at `path`, so the viewer may play it while trimming. */
   untrimmedOwner(path: string): string | undefined {
      return this.trims.owner(path);
   }
   cleanUp(days: number | null, now = Date.now()): Promise<void> {
      return this.trims.cleanUp(days, now);
   }

   private async mark(id: string, field: "viewedAt" | "editedAt" | "sharedAt"): Promise<void> {
      if (!this.store.writable) return;
      const stored = this.store.find(id);
      if (!stored || stored[field] !== undefined) return;
      stored[field] = Date.now();
      await this.store.write();
      if (field === "viewedAt") this.updateClips((clips) => clips.map((clip) => (clip.id === id ? { ...clip, watched: true } : clip)));
   }
   markViewed(id: string): Promise<void> {
      return this.mark(id, "viewedAt");
   }
   async markShared(path: string): Promise<void> {
      const target = normal(resolve(path));
      const share = this.store.data.clips
         .flatMap((clip) => clip.shareables)
         .find((entry) => safeRelative(entry.relativePath) && normal(resolve(this.root, entry.relativePath)) === target);
      if (share && this.store.writable) {
         share.usedAt = Date.now();
         await this.store.write();
      }
      const clip = this.clips.find((entry) => normal(entry.path) === target || entry.shareables.some((item) => normal(item.path) === target));
      if (clip) await this.mark(clip.id, "sharedAt");
   }
   /** Never opened, edited or shared, with only shareables AcroClip made by itself. */
   untouched(id: string): boolean {
      const stored = this.store.find(id);
      return (
         !!stored &&
         stored.viewedAt === undefined &&
         stored.editedAt === undefined &&
         stored.sharedAt === undefined &&
         stored.shareables.every((share) => share.automatic === true) &&
         !this.pendingJobs.some((job) => job.clipId === id && !this.shareables.isAutomatic(job.id))
      );
   }

   async mergeRecordings(olderId: string, newerId: string, trash: (path: string) => Promise<void>): Promise<MergeOutcome> {
      this.merging.add(olderId).add(newerId);
      try {
         return await mergeRecordings(
            {
               files: this.files,
               store: this.store,
               clips: () => this.clips,
               untouched: (id) => this.untouched(id),
               busy: (id) => this.runner.busy(id),
               changeFiles: (action) => this.changeFiles(action),
               claimOutput: (path) => this.claimOutput(path),
            },
            olderId,
            newerId,
            trash
         );
      } catch (error) {
         return { merged: false, reason: message(error) };
      } finally {
         this.merging.delete(olderId);
         this.merging.delete(newerId);
      }
   }

   keyframeStrip(id: string): Promise<KeyframeStrip | null> {
      return this.previews.keyframeStrip(this.visible(id), this.store.stored(id));
   }
   thumbnailsSettled(): Promise<void> {
      return this.previews.thumbnailsSettled();
   }
   storedLoudness(path: string): Promise<{ key: string; levels: number[] | undefined } | null> {
      const target = normal(resolve(path));
      const clip = this.clips.find((entry) => !entry.originalMissing && normal(entry.path) === target);
      return this.previews.storedLoudness(clip && this.store.find(clip.id));
   }
   storeLoudness(key: string, levels: readonly number[]): Promise<void> {
      return this.previews.storeLoudness(key, levels);
   }
   flushLoudness(): Promise<void> {
      return this.previews.flushLoudness();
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
      const info = await this.files.scannedInfo(actual);
      const directory = async () => {
         const folder = join(root, ".acroclip", "playback");
         await this.files.safeDirectory(folder);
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
