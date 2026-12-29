import { spawn } from "node:child_process";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultTagColor } from "../shared/palette";
import type { SourceTrack } from "../shared/source-tracks";
import type { ApplicationArtwork, CaptureDetails, Category, Clip, Job, TrimResult } from "../shared/types";
import { storeApplicationArtwork } from "./application-icons";
import { ClipTrims, coverAt } from "./clip-trims";
import { ClipApplications, applicationFolder, rememberApplicationFolder } from "./collection-applications";
import { CollectionEdits } from "./collection-edits";
import type { Deletion } from "./collection-edits";
import { CollectionFiles } from "./collection-files";
import { JobRunner, Shareables, clearJobLeftovers } from "./collection-jobs";
import { mergeRecordings } from "./collection-merge";
import type { MergeOutcome } from "./collection-merge";
import { carryClips } from "./collection-carry";
import { MetadataStore, markEmptied, metadataPath, readCollection } from "./collection-metadata";
import { ClipPreviews } from "./collection-previews";
import type { KeyframeStrip } from "./collection-previews";
import { annotate, cachedClip, scanCollection } from "./collection-scan";
import type { Discovery, KnownRecording } from "./collection-scan";
import { CollectionTree } from "./collection-tree";
import { moveToFreeName, normal, withinRoot } from "./file-ops";
import { probe } from "./media";
import { finishedPath, savingPath } from "./safety";
import { PlaybackCache } from "./playback";
import { sameValue } from "./same-value";
import { libraryMessages } from "./library-messages";
import { errorText } from "./error-message";

export type { MergeOutcome, KeyframeStrip };

// Windows hides the metadata folder, since tidying would otherwise delete the tags in it.
function hideFolder(path: string): void {
   if (process.platform !== "win32") return;
   spawn("attrib", ["+h", path], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
}

const quietSaveMs = 10_000;

interface CollectionOptions {
   /** The running AcroClip version. The first open after an update keeps a copy of the collection info. */
   version?: string;
   applications?: () => ApplicationArtwork[];
   beforeFolderChange?: () => void;
   /** Finishes what still belongs to the open collection before another one opens. */
   beforeClose?: () => Promise<void>;
   onOpen?: () => void;
   onChange?: () => void;
   onJob?: (job: Job) => void;
   onWarning?: (message: string, level: "log" | "warning" | "error") => void;
   onLog?: (message: string) => void;
   /** Tags, notes or thumbnails of this many clips were copied from the collection at `root`. */
   onCarried?: (clips: number, root: string) => void;
   mediaUrl?: (path: string) => string;
   scanConcurrency?: () => number;
   thumbnailConcurrency?: () => number;
   encoderThreads?: () => number;
   backgroundStrips?: boolean;
   /** The capture setup now, stored once as a guess on AcroClip's own clips that predate capture details. */
   assumeCapture?: () => CaptureDetails | undefined;
}

interface FileOwner {
   clipId: string;
   file: "clip" | "shareable" | "untrimmed";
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
   private readonly store = new MetadataStore(
      (directory) => this.files.safeDirectory(directory),
      () => this.options.version
   );
   private readonly tree = new CollectionTree({
      shareablesOwned: () => this.files.shareablesOwned(this.store.data.collectionId),
      registered: (relativePath) => this.store.data.clips.some((clip) => clip.relativePath === relativePath),
      active: (path) => this.activeOutputs.has(normal(path)),
   });
   readonly runner = new JobRunner((job) => {
      this.options.onJob?.(job);
      this.notify();
   });
   private readonly applications = new ClipApplications();
   readonly previews: ClipPreviews;
   private readonly shareables: Shareables;
   private readonly trims: ClipTrims;
   readonly edits: CollectionEdits;
   private readonly encoderThreads = () => this.options.encoderThreads?.() ?? 2;
   private readonly playbackCache = new PlaybackCache(this.encoderThreads);
   private playbackLifetime = new AbortController();
   private scanned = false;
   private opening = false;
   private syncing: { work: Promise<Clip[]>; full: boolean } | undefined;
   /** What the next sync looks at, and whether it matches clips even when the files look the same. */
   private due: { paths: Set<string> | "all"; forced: boolean } = { paths: "all", forced: false };
   private retryNeeded = false;
   private fileChanges: Promise<void> = Promise.resolve();
   private fileMutation: Promise<void> | undefined;
   private registering = new Map<string, KnownRecording>();
   private activeOutputs = new Set<string>();
   private merging = new Set<string>();
   private trimming = new Set<string>();
   private lookup: { clips: Clip[]; byId: Map<string, Clip>; owners: Map<string, FileOwner> } | undefined;

   constructor(options: CollectionOptions = {}) {
      this.options = options;
      this.previews = new ClipPreviews({
         files: this.files,
         metadata: () => this.store.data,
         clips: () => this.clips,
         updateClips: (update) => this.updateClips(update),
         ready: () => this.phase === "ready" && !this.syncing && !this.retryNeeded,
         merging: this.merging,
         url: (path) => this.url(path),
         warn: (text, level) => this.warn(text, level),
         // Listing comes first: thumbnails made during a scan slow it down, and are often for clips that end up off screen.
         thumbnailConcurrency: () => (this.phase === "ready" ? (options.thumbnailConcurrency?.() ?? 2) : 1),
         background: options.backgroundStrips === true,
      });
      this.shareables = new Shareables({
         files: this.files,
         store: this.store,
         jobs: this.runner,
         threads: this.encoderThreads,
         claimOutput: (path) => this.claimOutput(path),
         scan: (path) => this.scan([path]),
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
         changeFiles: (action) => this.changeFiles(() => action()),
         writeMetadata: () => this.store.write(),
         safeDirectory: (path) => this.files.safeDirectory(path),
         warn: (text, level) => this.warn(text, level),
         log: (text) => this.options.onLog?.(text),
         runJob: (spec, work) => this.runner.run(spec, work),
         encodeShareable: (...args) => this.shareables.encode(...args),
         claimOutput: (path) => this.claimOutput(path),
         threads: this.encoderThreads,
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
      const clip = this.clip(id);
      if (!clip) throw new Error(libraryMessages.clipGone);
      return clip;
   }
   clip(id: string): Clip | undefined {
      return this.find().byId.get(id);
   }
   /** Which clip a file belongs to. */
   owner(path: string): FileOwner | undefined {
      return this.find().owners.get(normal(resolve(path)));
   }
   private find() {
      if (this.lookup?.clips === this.clips) return this.lookup;
      const byId = new Map<string, Clip>();
      const owners = new Map<string, FileOwner>();
      const own = (path: string, owner: FileOwner) => !owners.has(normal(path)) && owners.set(normal(path), owner);
      for (const clip of this.clips) {
         byId.set(clip.id, clip);
         own(clip.path, { clipId: clip.id, file: "clip" });
         for (const share of clip.shareables) own(share.path, { clipId: clip.id, file: "shareable" });
         if (clip.untrimmed) own(clip.untrimmed.path, { clipId: clip.id, file: "untrimmed" });
      }
      return (this.lookup = { clips: this.clips, byId, owners });
   }
   private claimOutput(path: string): () => void {
      const key = normal(path);
      this.activeOutputs.add(key);
      return () => this.activeOutputs.delete(key);
   }
   private requireWritable(): void {
      if (!this.store.writable) throw new Error(libraryMessages.locked);
   }

   async open(root: string): Promise<void> {
      if (this.root) await this.options.beforeClose?.();
      this.opening = true;
      try {
         await this.openCollection(root);
      } catch (error) {
         this.phase = "error";
         this.scanError = errorText(error);
         this.notify();
         throw error;
      } finally {
         this.opening = false;
      }
      await this.enrichApplications(this.options.applications?.() ?? []);
      this.options.onOpen?.();
   }
   private async openCollection(root: string): Promise<void> {
      await this.fileChanges;
      if (this.pendingJobs.length) throw new Error(libraryMessages.shareablesPending);
      await this.idle();
      await this.store.settled();
      await mkdir(resolve(root), { recursive: true }).catch((error: unknown) => {
         throw new Error(libraryMessages.missing, { cause: error });
      });
      const nextRoot = await realpath(resolve(root));
      const previous = this.scanned && normal(this.root) !== normal(nextRoot) ? this.root : undefined;
      this.playbackLifetime.abort();
      this.playbackLifetime = new AbortController();
      this.store.reset();
      this.files.reset(nextRoot, this.store.data);
      await this.files.safeDirectory(join(nextRoot, ".acroclip"));
      hideFolder(join(nextRoot, ".acroclip"));
      await clearJobLeftovers(join(nextRoot, ".acroclip"));
      this.playbackCache.cancelAll();
      await this.previews.reset();
      this.warnings = [];
      this.clips = [];
      this.folders = [];
      this.applications.reset();
      this.scanned = false;
      this.due = { paths: "all", forced: false };
      this.tree.reset(nextRoot);
      this.discovery = undefined;
      this.phase = "loading";
      this.scanError = "";
      this.notify();
      await this.loadMetadata(nextRoot);
      if (previous && this.store.writable) {
         this.store.data.carryFrom = previous;
         // Reading a large folder can take a while, and closing AcroClip halfway shouldn't forget where the clips came from.
         await this.storeFound();
      }
      this.clips = (await this.previews.index(false))
         ? this.store.data.clips.flatMap((stored) => cachedClip(stored, this.files, this.store.data, this.previews, this.trims, (path) => this.url(path)) ?? [])
         : [];
      await this.applications.load(nextRoot, this.store.data, new Set(this.clips.map((clip) => clip.id)));
      this.notify();
      await this.scan();
      await this.carry();
      void this.playbackCache.prune(join(nextRoot, ".acroclip", "playback"));
   }
   /** Copies what the previous collection knows about the clips that are here too. One that can't be read now is tried again on the next open. */
   private async carry(): Promise<void> {
      const { data, writable } = this.store;
      const from = data.carryFrom;
      if (!from || !writable) return;
      try {
         const known = await readCollection(from);
         if (!known) return;
         const shown = new Set(this.clips.filter((clip) => !clip.originalMissing).map((clip) => clip.id));
         const { changed, noticeable } = await carryClips({ root: from, metadata: known }, { root: this.root, metadata: data, shown });
         data.carryFrom = undefined;
         if (changed) await this.scan();
         else await this.storeFound();
         if (noticeable) this.options.onCarried?.(noticeable, from);
      } catch (error) {
         this.options.onLog?.(`collection: couldn't copy clip info from the previous folder: ${errorText(error)}`);
      }
   }
   private async loadMetadata(root: string): Promise<void> {
      const loaded = await this.store.load(metadataPath(root));
      if (loaded === "restored") this.warn("Collection info was restored from its backup. Recent tag or shareable changes may be missing.");
      if (loaded === "damaged")
         this.warn("Collection info is damaged. Your videos still play, but tags and shareables are locked so the backup stays intact.", "error");
      await this.trims.recover().catch((error: unknown) => this.warn(`Couldn't check for interrupted trims: ${errorText(error)}`, "log"));
      this.files.reset(root, this.store.data);
   }

   async clearCache(): Promise<void> {
      const root = this.root;
      if (!root) return;
      if (this.pendingJobs.length) throw new Error(libraryMessages.shareablesPending);
      await this.fileChanges;
      await this.idle();
      if (root !== this.root) throw new Error(libraryMessages.collectionChanged);
      this.playbackLifetime.abort();
      this.playbackLifetime = new AbortController();
      this.playbackCache.cancelAll();
      await this.previews.clear();
      for (const folder of ["thumbnails", "playback"]) await rm(join(root, ".acroclip", folder), { recursive: true, force: true });
      await this.open(root);
   }
   async statsDirectory(root: string): Promise<string> {
      if (root !== this.root) throw new Error(libraryMessages.collectionChanged);
      const directory = join(root, ".acroclip", "stats");
      await this.files.safeDirectory(directory);
      return directory;
   }

   /**
    * Checks the folder for changes and scans when there are any. With `paths` it only looks at those,
    * which is what makes following a file watcher cheap. Without, it looks at every file.
    */
   refresh(paths?: readonly string[]): Promise<Clip[]> {
      return this.opening || !this.root ? Promise.resolve(this.clips) : this.sync(paths, false);
   }
   /** Matches the clips to the files again, also when nothing seems to have changed. */
   scan(paths?: readonly string[]): Promise<Clip[]> {
      return this.sync(paths, true);
   }
   /** One sync runs at a time. Paths named while one runs, or while files change, are looked at right after. */
   private sync(paths: readonly string[] | undefined, forced: boolean): Promise<Clip[]> {
      if (!paths && this.syncing?.full && !this.fileMutation) return this.syncing.work;
      if (!paths) this.due.paths = "all";
      else if (this.due.paths !== "all") for (const path of paths) this.due.paths.add(path);
      this.due.forced ||= forced;
      return this.syncDue();
   }
   private syncDue(): Promise<Clip[]> {
      const blocked = this.fileMutation ?? (this.syncing && this.idle());
      if (blocked) return blocked.then(() => this.syncDue());
      const { paths, forced } = this.due;
      if (!forced && paths !== "all" && !paths.size) return Promise.resolve(this.clips);
      this.due = { paths: new Set(), forced: false };
      const work = this.runSync(paths, forced).finally(() => {
         this.syncing = undefined;
      });
      this.syncing = { work, full: paths === "all" };
      return work;
   }
   private async idle(): Promise<void> {
      while (this.syncing) await this.syncing.work.catch(() => undefined);
   }
   private async runSync(paths: ReadonlySet<string> | "all", forced: boolean): Promise<Clip[]> {
      const { phase, scanError } = this;
      if (!this.scanned && phase === "error") {
         this.phase = "loading";
         this.scanError = "";
         this.notify();
      }
      try {
         if (await this.store.replaced()) {
            this.options.onLog?.("collection: another collection is in this folder now, so its info is used");
            await this.loadMetadata(this.root);
            this.tree.reset(this.root);
         }
         const [changed, current] = await Promise.all([this.tree.update(paths), this.store.current()]);
         if (forced || changed || !current || this.retryNeeded || phase === "error") await this.match(paths === "all");
         return this.clips;
      } catch (error) {
         this.phase = "error";
         this.scanError = errorText(error);
         if (phase !== "error" || scanError !== this.scanError) this.notify();
         throw error;
      }
   }
   private async match(full: boolean): Promise<void> {
      const root = this.root;
      if (!root) return;
      const result = await scanCollection({
         files: this.files,
         tree: this.tree,
         metadata: this.store.data,
         previews: this.previews,
         trims: this.trims,
         prior: this.clips,
         first: !this.scanned,
         full,
         recording: (path) => this.registering.get(normal(path)),
         assumeCapture: this.options.assumeCapture,
         concurrency: () => this.options.scanConcurrency?.() ?? 1,
         url: (path) => this.url(path),
         warn: (text, level) => this.warn(text, level),
         discovered: (discovery, folders) => {
            this.discovery = discovery;
            this.folders = folders;
            this.notify();
         },
         working: () => {
            if (!this.scanned) return;
            this.phase = "refreshing";
            this.notify();
         },
         progress: (clips) => {
            this.clips = clips;
            this.notify();
         },
      });
      this.retryNeeded = result.retry;
      await this.applications.load(root, this.store.data, new Set(result.clips.map((clip) => clip.id)));
      if (!sameValue(this.folders, result.folders)) this.folders = result.folders;
      // Tags may have changed while files were read.
      this.clips = annotate(result.clips, this.store.data);
      this.scanned = true;
      this.phase = "ready";
      this.scanError = "";
      this.notify();
      if (this.store.writable) await this.storeFound();
      this.previews.scheduleFill();
   }
   /** The clips are right whether or not their info can be stored, so a full or read-only drive is a warning. The next look tries again. */
   private async storeFound(): Promise<void> {
      try {
         await this.store.write();
         this.warnings = this.warnings.filter((text) => text !== libraryMessages.notStored);
      } catch (error) {
         this.warn(libraryMessages.notStored, "error");
         this.options.onLog?.(`collection: couldn't write collection info: ${errorText(error)}`);
      }
   }

   /** Resolves once every queued file change has finished. */
   finishFileChanges(): Promise<void> {
      return this.fileChanges;
   }
   /** `action` can name the paths it changes through `touch`. Otherwise every file is looked at afterwards. */
   private changeFiles<T>(action: (touch: (...paths: string[]) => void) => Promise<T>): Promise<T> {
      const root = this.root;
      const result = this.fileChanges.then(async () => {
         if (root !== this.root || this.opening || !this.scanned) throw new Error("Your collection is still opening. Try again in a moment.");
         this.requireWritable();
         let release!: () => void;
         this.fileMutation = new Promise<void>((resolve) => {
            release = resolve;
         });
         let touched: string[] | undefined;
         try {
            await this.idle();
            await this.previews.pause();
            return await action((...paths) => void (touched = [...(touched ?? []), ...paths]));
         } finally {
            this.fileMutation = undefined;
            release();
            this.previews.resume();
            await this.scan(touched);
         }
      });
      this.fileChanges = result.then(
         () => undefined,
         () => undefined
      );
      return result;
   }

   /**
    * Moves what's picked of each clip to the trash, and carries on past files that can't go there. Shareables are
    * deleted right away while the clip's video is there to make them from.
    * A clip leaves the library as soon as its file is gone. `deleted` hears of each one.
    */
   async deleteFiles(picked: readonly Deletion[], trash: (path: string) => Promise<void>, deleted?: (clip: Clip, deletion: Deletion) => void): Promise<void> {
      this.requireWritable();
      const gone: string[] = [];
      let failure: unknown;
      for (const deletion of picked) {
         const clip = this.clip(deletion.id);
         const removed: string[] = [];
         try {
            const paths = await this.edits.filesForDeletion(deletion);
            const replaceable = await this.edits.replaceable(deletion.id);
            for (const path of paths) {
               await (replaceable.has(path) ? rm(path, { force: true }) : trash(path));
               removed.push(path);
            }
         } catch (error) {
            failure ??= error;
         }
         if (!removed.length) continue;
         gone.push(...removed);
         this.edits.forget(deletion.id, removed);
         if (!this.store.find(deletion.id)) this.updateClips((clips) => clips.filter((entry) => entry.id !== deletion.id));
         if (clip) deleted?.(clip, deletion);
      }
      if (gone.length) await this.scan(gone);
      if (failure) throw failure;
   }

   async registerRecording(path: string, source: string, application?: ApplicationArtwork, grouped = false): Promise<Clip> {
      const actual = await realpath(path);
      if (!withinRoot(this.root, actual)) throw new Error(libraryMessages.videoOutside);
      const known: KnownRecording = { source };
      try {
         const artwork = application && (await storeApplicationArtwork(this.root, application));
         if (artwork) known.application = artwork;
      } catch {}
      if (application && grouped) rememberApplicationFolder(this.root, this.store.data, application.id, actual);
      const key = normal(actual);
      this.registering.set(key, known);
      try {
         await this.scan([actual]);
         // A file that's still settling after its save gets a second look.
         if (!this.owner(actual)) await this.scan([actual]);
      } finally {
         this.registering.delete(key);
      }
      const owner = this.owner(actual);
      if (!owner) throw new Error("Saved the clip, but couldn't read it back. It's in your collection folder.");
      await this.previews.thumbnailNow(owner.clipId);
      return this.visible(owner.clipId);
   }
   /**
    * Adds recordings whose save was cut off because the recorder, AcroClip or the computer stopped. The muxer closes its
    * file on its own, so what it got usually plays. Files that don't play stay where they are. Returns the added names.
    */
   async finishInterruptedSaves(saving: readonly string[]): Promise<string[]> {
      await this.refresh();
      const active = new Set(saving.map((path) => normal(savingPath(path))));
      const added: string[] = [];
      for (const { path, relativePath } of this.tree.list().files.filter((file) => file.saving)) {
         if (active.has(normal(path)) || this.store.data.clips.some((clip) => clip.relativePath === relativePath)) continue;
         try {
            // Another recorder may still be finishing it, as after AcroClip crashed and was started again.
            if (Date.now() - (await stat(path)).mtimeMs < quietSaveMs || !((await probe(path)).duration > 0)) continue;
            const destination = await this.changeFiles(async (touch) => {
               const free = await moveToFreeName(path, finishedPath(path));
               touch(path, free);
               return free;
            });
            added.push(basename(destination));
         } catch (error) {
            this.options.onLog?.(`collection: left ${basename(path)} as it is: ${errorText(error)}`);
         }
      }
      return added;
   }
   applicationFolder(applicationId: string | undefined, name: string): string {
      return applicationFolder(this.root, this.store.data, applicationId, name);
   }
   async enrichApplications(artworks: ApplicationArtwork[]): Promise<void> {
      if (this.opening || !this.scanned || !this.store.writable) return;
      await this.fileChanges;
      await this.idle();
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

   /** Shows a change to tags or notes, then stores it. Tagging a hundred clips is still one write. */
   private async changeAnnotations(change: () => void): Promise<void> {
      this.requireWritable();
      change();
      this.clips = annotate(this.clips, this.store.data);
      this.notify();
      await this.store.write();
   }
   async createCategory(name: string, color = defaultTagColor, icon = "tag", clipId?: string): Promise<string> {
      let id = "";
      await this.changeAnnotations(() => {
         id = this.store.createCategory(name, color, icon, clipId === undefined ? undefined : this.store.find(clipId));
      });
      return id;
   }
   updateCategory(id: string, name: string, color: string, icon: string): Promise<void> {
      return this.changeAnnotations(() => this.store.updateCategory(id, name, color, icon));
   }
   reorderCategory(id: string, beforeId: string | null): Promise<void> {
      return this.changeAnnotations(() => this.store.reorderCategory(id, beforeId));
   }
   deleteCategory(id: string): Promise<void> {
      return this.changeAnnotations(() => this.store.deleteCategory(id));
   }
   tagClips(ids: readonly string[], categoryId: string, tagged: boolean): Promise<void> {
      return this.changeAnnotations(() => this.store.tagClips(ids, categoryId, tagged));
   }
   setNotes(id: string, notes: string): Promise<void> {
      return this.changeAnnotations(() => this.store.setNotes(id, notes));
   }

   async createShareable(id: string, targetMB: number, automatic = false, part?: { start: number; end: number; off?: number[] | undefined }): Promise<void> {
      if (!Number.isFinite(targetMB) || targetMB < 0.1 || targetMB > 10000) throw new Error("Choose a size limit between 0.1 and 10,000 MB.");
      this.requireWritable();
      const clip = this.visible(id);
      if (clip.originalMissing) throw new Error(libraryMessages.originalMissing);
      if (!automatic) {
         this.store.stored(id).editedAt ??= Date.now();
         await this.store.write();
      }
      await this.shareables.create(id, clip.relativePath, targetMB, automatic, part && (await this.trims.sharePart(id, part)));
   }
   automaticShareable(clipId: string, shareableId: string): boolean {
      return !!this.store.find(clipId)?.shareables.find((share) => share.id === shareableId)?.automatic;
   }
   async cancelAutomaticShareables(clipId: string): Promise<boolean> {
      const pending = () => this.pendingJobs.filter((job) => job.clipId === clipId && this.shareables.isAutomatic(job.id));
      const cancelled = pending().length > 0;
      for (const job of pending()) this.runner.cancel(job.id);
      while (pending().length) await this.runner.current();
      return cancelled;
   }
   async trimClip(id: string, start: number, end: number, mode: "copy" | "replace", off?: number[]): Promise<TrimResult | null> {
      // Each trim is planned on the files as they were when it was asked for, so a second one can't queue behind it.
      if (this.trimming.has(id)) throw new Error("This clip is already being trimmed.");
      this.trimming.add(id);
      try {
         return await this.trims.trim(id, start, end, mode, off);
      } finally {
         this.trimming.delete(id);
      }
   }
   /** The sources a trim can leave out, by their track in the untrimmed recording. */
   trimSources(id: string): Promise<SourceTrack[]> {
      if (this.visible(id).originalMissing) return Promise.resolve([]);
      return this.trims.sources(id);
   }
   cleanUp(days: number | null, now = Date.now()): Promise<void> {
      return this.trims.cleanUp(days, now);
   }

   async markViewed(id: string): Promise<void> {
      const stored = this.store.find(id);
      if (!this.store.writable || !stored || stored.viewedAt !== undefined) return;
      stored.viewedAt = Date.now();
      await this.store.write();
   }
   async markWatched(id: string): Promise<void> {
      const stored = this.store.find(id);
      if (!this.store.writable || !stored || stored.watchedAt !== undefined) return;
      stored.watchedAt = Date.now();
      this.updateClips((clips) => clips.map((clip) => (clip.id === id ? { ...clip, watched: true } : clip)));
      await this.store.write();
   }
   async setCover(id: string, at: number | null): Promise<void> {
      this.requireWritable();
      const clip = this.visible(id);
      if (clip.originalMissing) throw new Error(libraryMessages.originalMissing);
      const stored = this.store.stored(id);
      const recording = stored.untrimmed ?? { identity: stored.identity, start: 0, end: clip.duration };
      if (at === null && stored.cover) markEmptied(stored, "cover");
      stored.cover = at === null ? undefined : { identity: recording.identity, at: Math.min(recording.start + at, recording.end) };
      stored.editedAt ??= Date.now();
      const cover = coverAt(stored);
      await this.previews.coverChanged(clip, stored.identity, cover);
      this.updateClips((clips) =>
         clips.map((entry) => {
            if (entry.id !== id) return entry;
            const next = { ...entry };
            if (cover === undefined) delete next.cover;
            else next.cover = cover;
            return next;
         })
      );
      await this.store.write();
   }
   /** Clips on their way to the trash, also the ones a crash or shutdown left behind. */
   get deleting(): string[] {
      return this.store.data.clips.flatMap((clip) => (clip.deletingAt === undefined ? [] : [clip.id]));
   }
   /** Stores that these clips are on their way to the trash, or no longer are. Counts as an edit, so a save won't merge them away. */
   async setDeleting(ids: readonly string[], deleting: boolean): Promise<void> {
      this.requireWritable();
      const now = Date.now();
      for (const id of ids) {
         const stored = this.store.find(id);
         if (!stored) continue;
         stored.editedAt ??= now;
         stored.deletingAt = deleting ? now : undefined;
      }
      await this.store.write();
   }
   /** Remembers that these files were copied or dragged out of the app. */
   async markShared(paths: readonly string[]): Promise<void> {
      if (!this.store.writable) return;
      const now = Date.now();
      const first = new Set<string>();
      let changed = false;
      for (const path of paths) {
         const owner = this.owner(path);
         const stored = owner && this.store.find(owner.clipId);
         if (!stored) continue;
         const target = normal(resolve(path));
         const share = owner.file === "shareable" && stored.shareables.find((entry) => normal(resolve(this.root, entry.relativePath)) === target);
         if (share) {
            share.usedAt = now;
            changed = true;
         }
         if (stored.sharedAt !== undefined) continue;
         stored.sharedAt = now;
         first.add(stored.id);
      }
      if (first.size) this.updateClips((clips) => clips.map((clip) => (first.has(clip.id) ? { ...clip, shared: true } : clip)));
      if (changed || first.size) await this.store.write();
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

   async mergeRecordings(olderId: string, newerId: string, trash: (path: string) => Promise<void>, signal?: AbortSignal): Promise<MergeOutcome> {
      this.merging.add(olderId).add(newerId);
      try {
         return await mergeRecordings(
            {
               files: this.files,
               store: this.store,
               clips: () => this.clips,
               untouched: (id) => this.untouched(id),
               busy: (id) => this.runner.busy(id),
               changeFiles: (action) => this.changeFiles(() => action()),
               claimOutput: (path) => this.claimOutput(path),
            },
            olderId,
            newerId,
            trash,
            signal
         );
      } catch (error) {
         return { merged: false, reason: errorText(error) };
      } finally {
         this.merging.delete(olderId);
         this.merging.delete(newerId);
      }
   }

   keyframeStrip(id: string): Promise<KeyframeStrip | null> {
      return this.previews.keyframeStrip(this.visible(id), this.store.stored(id));
   }
   storedLoudness(path: string): Promise<{ key: string; levels: number[] | undefined } | null> {
      const owner = this.owner(path);
      return this.previews.storedLoudness(owner?.file === "clip" && !this.clip(owner.clipId)?.originalMissing ? this.store.find(owner.clipId) : undefined);
   }

   async playback(path: string, track?: number | number[], signal?: AbortSignal, options: { compatible?: boolean | undefined } = {}): Promise<string> {
      const lifetime = this.playbackLifetime.signal;
      const operation = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
      const root = this.root;
      const actual = await realpath(path);
      if (root !== this.root || !withinRoot(root, actual)) throw new Error(libraryMessages.videoOutside);
      if (!this.owner(actual)) throw new Error(libraryMessages.videoOutside);
      const info = await this.files.scannedInfo(actual);
      const directory = async () => {
         const folder = join(root, ".acroclip", "playback");
         await this.files.safeDirectory(folder);
         return folder;
      };
      const result = await this.playbackCache
         .prepare(actual, directory, track, { signal: operation, compatible: options.compatible === true, ...(info ? { info } : {}) })
         .catch((error: unknown) => {
            const text = errorText(error);
            if (operation.aborted || /^(The |That |Choose |Cancelled$|ff(mpeg|probe) is missing)/.test(text)) throw error;
            this.warn(`Playback preparation failed for ${basename(actual)}: ${text}`, "log");
            throw new Error("This video couldn't be prepared for playback. It may be damaged or use a format AcroClip can't convert.", { cause: error });
         });
      if (root !== this.root) throw new Error(libraryMessages.collectionChanged);
      return this.url(result);
   }
}
