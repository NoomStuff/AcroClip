import { existsSync } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { Clip } from "../shared/types";
import type { CollectionFiles } from "./collection-files";
import { coverAt } from "./clip-trims";
import type { Metadata, StoredClip } from "./collection-metadata";
import { inFolder } from "./file-ops";
import { KillCache, LoudnessCache } from "./preview-cache";
import { createKeyframeStrip, createThumbnail, keyframeStripColumns, keyframeStripFrames, loudnessEnvelope } from "./media";
import { errorText } from "./error-message";
import { bestStreak, showsSiege, siegeKills } from "./siege-kills";

export type KeyframeStrip = { url: string; frames: number; columns: number };
type StripJob = {
   order: number;
   started: boolean;
   promise: Promise<KeyframeStrip | null>;
   run: () => Promise<KeyframeStrip | null>;
   settle: (result: Promise<KeyframeStrip | null>) => void;
};
type ThumbnailIndex = { directory: string; files: Set<string>; urls: Map<string, { url: string; current: boolean }> };
type ThumbnailJob = { identity: string; source: string; duration: number; order: number; at: number | undefined };

const thumbnailName = (identity: string, cover?: number) =>
   cover === undefined ? `${identity}.content-frame-v2.jpg` : `${identity}.cover-${Math.round(cover * 1000)}.jpg`;
const legacyThumbnailNames = (identity: string) => [`${identity}.last-keyframe-v1.jpg`, `${identity}.jpg`];

interface PreviewHost {
   files: CollectionFiles;
   metadata(): Metadata;
   clips(): readonly Clip[];
   /** Replaces the visible clips with `update` of them and tells the window, unless nothing changed. */
   updateClips(update: (clips: Clip[]) => Clip[]): void;
   /** Scanned without errors, so background work sees the whole collection. */
   ready(): boolean;
   /** Clips whose files are about to change, which background work skips. */
   merging: ReadonlySet<string>;
   url(path: string): string;
   warn(text: string, level?: "log" | "warning" | "error"): void;
   thumbnailConcurrency?: (() => number) | undefined;
   /** Prepares hover strips and peak moments for every clip while idle, not only on request. */
   background: boolean;
   /** Someone is likely playing, so the search for kills waits. */
   capturing(): boolean;
}

/**
 * Thumbnails, hover keyframe strips, loudness envelopes and kill times in `.acroclip/thumbnails`. All of it is a cache that can be
 * rebuilt from the clips, so failures are logged and remembered rather than retried in a loop.
 */
export class ClipPreviews {
   private readonly host: PreviewHost;
   private thumbnailFiles: ThumbnailIndex | undefined;
   /** Frames picked as thumbnail, by the identity of their file. */
   private covers = new Map<string, number>();
   private thumbnailSources = new Map<string, string>();
   private thumbnailJobs = new Map<string, ThumbnailJob>();
   private thumbnailsRunning = new Map<string, Promise<void>>();
   private thumbnailFailed = new Set<string>();
   private thumbnailLifetime = new AbortController();
   private thumbnailPublish: ReturnType<typeof setTimeout> | undefined;
   // Renames, moves and deletions wait for ffmpeg to let go of the files, since Windows can't change an open file.
   private thumbnailsPaused = 0;
   private stripJobs = new Map<string, StripJob>();
   private stripOrder = 0;
   private stripWorking = false;
   private stripFill: ReturnType<typeof setTimeout> | undefined;
   private stripFailed = new Set<string>();
   private stripGeneration = 0;
   private loudnessStore: { root: string; cache: LoudnessCache } | undefined;
   private loudnessFill: ReturnType<typeof setTimeout> | undefined;
   private loudnessFilling = false;
   private loudnessFailed = new Set<string>();
   private killStore: { root: string; cache: KillCache } | undefined;
   private killFill: ReturnType<typeof setTimeout> | undefined;
   private killFilling = false;
   private killsFailed = new Set<string>();
   private killSearches = new Set<Promise<unknown>>();
   private killLifetime = new AbortController();
   private resumed = Promise.resolve();
   private markResumed: () => void = () => undefined;
   constructor(host: PreviewHost) {
      this.host = host;
   }

   private get directory(): string {
      return join(this.host.files.root, ".acroclip", "thumbnails");
   }

   /** Stops thumbnail work and forgets what belonged to the previous collection. */
   async reset(): Promise<void> {
      await this.stopThumbnails();
      this.thumbnailFiles = undefined;
      this.thumbnailSources.clear();
      this.thumbnailFailed.clear();
   }
   /** Drops every cached result and failure before the cache folder is deleted. */
   async clear(): Promise<void> {
      clearTimeout(this.stripFill);
      clearTimeout(this.loudnessFill);
      clearTimeout(this.killFill);
      this.stripGeneration++;
      for (const [output, job] of this.stripJobs)
         if (!job.started) {
            this.stripJobs.delete(output);
            job.settle(Promise.resolve(null));
         }
      await this.stopThumbnails();
      // A strip still being written would fail once its folder is gone, and stay marked as failed.
      await Promise.all([...this.stripJobs.values()].map((job) => job.promise.catch(() => undefined)));
      this.stripFailed.clear();
      this.loudnessFailed.clear();
      this.loudnessStore?.cache.discard();
      this.loudnessStore = undefined;
      this.killsFailed.clear();
      this.killStore?.cache.discard();
      this.killStore = undefined;
   }

   /**
    * Lists the thumbnails folder. A scan keeps names a running job added to the earlier listing, which it may have missed.
    * Returns whether thumbnails are available at all.
    */
   async index(keepKnown: boolean): Promise<boolean> {
      this.covers = new Map(
         this.host.metadata().clips.flatMap((stored) => {
            const at = coverAt(stored);
            return at === undefined ? [] : [[stored.identity, at]];
         })
      );
      const directory = this.directory;
      let listed: ThumbnailIndex | undefined;
      try {
         await this.host.files.safeDirectory(directory);
         const entries = await readdir(directory, { withFileTypes: true });
         listed = { directory, files: new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name)), urls: new Map() };
      } catch (error) {
         this.host.warn(`Preview thumbnails are unavailable: ${errorText(error)}`, "log");
      }
      if (keepKnown && listed && this.thumbnailFiles?.directory === listed.directory) for (const name of this.thumbnailFiles.files) listed.files.add(name);
      this.thumbnailFiles = listed;
      return !!listed;
   }
   /** The thumbnail a clip shows before its file is checked. */
   known(clipId: string, identity: string): string {
      this.thumbnailSources.set(clipId, identity);
      return this.thumbnailUrl(identity);
   }
   /** The clip's thumbnail, queueing it when it doesn't exist yet. */
   want(clipId: string, identity: string, source: string, duration: number, createdAt: number): string {
      this.thumbnailSources.set(clipId, identity);
      const thumbnails = this.thumbnailFiles;
      const known = this.thumbnail(identity);
      if (thumbnails && !known.current && !this.thumbnailFailed.has(identity) && !this.thumbnailsRunning.has(identity)) {
         const queued = this.thumbnailJobs.get(identity);
         const at = this.covers.get(identity);
         if (queued) Object.assign(queued, { source, duration, at, order: Math.max(queued.order, createdAt) });
         else this.thumbnailJobs.set(identity, { identity, source, duration, at, order: createdAt });
         this.makeThumbnails();
      }
      return known.url;
   }
   /** Makes the thumbnail a clip now wants, and drops the one it had picked before. */
   async coverChanged(clip: Clip, identity: string, cover: number | undefined): Promise<void> {
      const previous = this.covers.get(identity);
      if (cover === undefined) this.covers.delete(identity);
      else this.covers.set(identity, cover);
      this.thumbnailFiles?.urls.delete(identity);
      this.thumbnailFailed.delete(identity);
      this.want(clip.id, identity, clip.path, clip.duration, Infinity);
      await this.thumbnailNow(clip.id);
      if (previous === undefined || previous === cover || !this.thumbnailFiles) return;
      const old = thumbnailName(identity, previous);
      if (this.thumbnailFiles.files.delete(old)) await rm(join(this.thumbnailFiles.directory, old), { force: true }).catch(() => undefined);
   }
   /** Forgets clips that are no longer visible. */
   keep(visible: ReadonlySet<string>): void {
      for (const id of this.thumbnailSources.keys()) if (!visible.has(id)) this.thumbnailSources.delete(id);
   }
   /** `clips` with every thumbnail made since they were listed. */
   withThumbnails(clips: Clip[]): Clip[] {
      let changed = false;
      const next = clips.map((clip) => {
         const thumbnail = this.thumbnailUrl(this.thumbnailSources.get(clip.id));
         if (!thumbnail || thumbnail === clip.thumbnail) return clip;
         changed = true;
         return { ...clip, thumbnail };
      });
      return changed ? next : clips;
   }
   /** Holds new thumbnail work and waits for running ffmpeg to let go of the clips. Searches for kills take longer, so they stop and start over. Pair with `resume`. */
   async pause(): Promise<void> {
      if (!this.thumbnailsPaused++) this.resumed = new Promise((resolve) => (this.markResumed = resolve));
      this.killLifetime.abort();
      this.killLifetime = new AbortController();
      await Promise.all([...this.thumbnailsRunning.values(), ...this.killSearches]);
   }
   resume(): void {
      if (!--this.thumbnailsPaused) this.markResumed();
      this.makeThumbnails();
   }
   /** Makes the clip's thumbnail before anything else that's queued, and waits for it. */
   async thumbnailNow(clipId: string): Promise<void> {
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
      this.host.updateClips((clips) => this.withThumbnails(clips));
   }
   async thumbnailsSettled(): Promise<void> {
      while (this.thumbnailsRunning.size) await Promise.all(this.thumbnailsRunning.values());
      if (this.thumbnailPublish) {
         clearTimeout(this.thumbnailPublish);
         this.thumbnailPublish = undefined;
         this.host.updateClips((clips) => this.withThumbnails(clips));
      }
   }

   private thumbnailUrl(identity: string | undefined): string {
      return identity === undefined ? "" : this.thumbnail(identity).url;
   }
   private thumbnail(identity: string): { url: string; current: boolean } {
      const thumbnails = this.thumbnailFiles;
      if (!thumbnails) return { url: "", current: false };
      let known = thumbnails.urls.get(identity);
      if (!known) {
         const wanted = thumbnailName(identity, this.covers.get(identity));
         const name = [wanted, thumbnailName(identity), ...legacyThumbnailNames(identity)].find((file) => thumbnails.files.has(file));
         known = { url: name ? this.host.url(inFolder(thumbnails.directory, name)) : "", current: name === wanted };
         thumbnails.urls.set(identity, known);
      }
      return known;
   }
   private thumbnailLimit(): number {
      return Math.max(1, Math.min(8, this.host.thumbnailConcurrency?.() ?? 2));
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
   private async makeThumbnail(job: ThumbnailJob, thumbnails: ThumbnailIndex, signal: AbortSignal): Promise<void> {
      const name = thumbnailName(job.identity, job.at);
      const path = join(thumbnails.directory, name);
      const temporary = `${path}.${randomUUID()}.jpg`;
      try {
         await createThumbnail(job.source, temporary, job.duration, { signal, at: job.at });
         if (signal.aborted) return;
         await rename(temporary, path);
         // A scan listing the folder mid-job would replace this job's listing and miss the new file.
         const current = this.thumbnailFiles;
         const indexes = current && current !== thumbnails && current.directory === thumbnails.directory ? [thumbnails, current] : [thumbnails];
         for (const index of indexes) {
            index.files.add(name);
            index.urls.delete(job.identity);
         }
         for (const old of legacyThumbnailNames(job.identity)) {
            let listed = false;
            for (const index of indexes) listed = index.files.delete(old) || listed;
            if (listed) await rm(join(thumbnails.directory, old), { force: true }).catch(() => undefined);
         }
         this.publishThumbnails();
      } catch (error) {
         if (signal.aborted || !existsSync(job.source)) return;
         this.thumbnailFailed.add(job.identity);
         this.host.warn(`Preview thumbnail unavailable for ${basename(job.source)}: ${errorText(error)}`, "log");
      } finally {
         await rm(temporary, { force: true }).catch(() => undefined);
      }
   }
   private publishThumbnails(): void {
      if (this.thumbnailPublish) return;
      this.thumbnailPublish = setTimeout(() => {
         this.thumbnailPublish = undefined;
         this.host.updateClips((clips) => this.withThumbnails(clips));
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

   /** The clip's hover strip, made now ahead of background work when it doesn't exist yet. */
   keyframeStrip(clip: Clip, stored: StoredClip): Promise<KeyframeStrip | null> {
      return this.requestStrip(clip, stored, ++this.stripOrder, true);
   }
   private stripFile(identity: string, duration: number): string {
      return join(this.directory, `${identity}.keyframes-v2-${keyframeStripFrames(duration)}.jpg`);
   }
   private async requestStrip(clip: Clip, stored: StoredClip, order: number, existing: boolean): Promise<KeyframeStrip | null> {
      if (clip.originalMissing || !(clip.duration > 0)) return null;
      const frames = keyframeStripFrames(clip.duration);
      const root = this.host.files.root;
      const output = this.stripFile(stored.identity, clip.duration);
      const strip: KeyframeStrip = { url: this.host.url(output), frames, columns: keyframeStripColumns(frames) };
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
            const source = await this.host.files.resolve(stored);
            if (!source || this.host.files.root !== root) return null;
            await this.host.files.safeDirectory(dirname(output));
            await createKeyframeStrip(source, output, clip.duration, frames);
            return strip;
         },
         settle,
      });
      void this.makeStrips();
      return promise;
   }
   /** Prepares missing strips a few seconds after a scan, once thumbnails are done. */
   scheduleFill(): void {
      if (!this.host.background) return;
      clearTimeout(this.stripFill);
      this.stripFill = setTimeout(
         () => void this.fillStrips().catch((error: unknown) => this.host.warn(`Hover previews could not be prepared: ${errorText(error)}`, "log")),
         3000
      );
      this.stripFill.unref?.();
   }
   private async fillStrips(): Promise<void> {
      const root = this.host.files.root;
      if (!root || !this.host.ready()) return;
      if (this.thumbnailJobs.size || this.thumbnailsRunning.size) {
         this.scheduleFill();
         return;
      }
      const directory = this.directory;
      const names = new Set(await readdir(directory).catch(() => [] as string[]));
      if (root !== this.host.files.root) return;
      const metadata = this.host.metadata();
      const known = new Set(metadata.clips.map((stored) => stored.identity));
      for (const name of names) {
         const match = /^([a-f0-9]{64})\.keyframes-v(\d+)-\d+\.jpg$/i.exec(name);
         if (match && (!known.has(match[1]!) || match[2] !== "2")) await rm(join(directory, name), { force: true }).catch(() => undefined);
      }
      const storedClips = new Map(metadata.clips.map((stored) => [stored.id, stored]));
      const generation = this.stripGeneration;
      const failed = (output: string) => generation === this.stripGeneration && this.stripFailed.add(output);
      for (const clip of this.host.clips()) {
         const stored = storedClips.get(clip.id);
         if (!stored || this.host.merging.has(clip.id) || clip.originalMissing || !(clip.duration > 0)) continue;
         const output = this.stripFile(stored.identity, clip.duration);
         if (names.has(basename(output)) || this.stripFailed.has(output)) continue;
         void this.requestStrip(clip, stored, clip.createdAt - 1e13, false).then(
            (strip) => strip || failed(output),
            (error: unknown) => {
               failed(output);
               this.host.warn(`Hover preview unavailable for ${clip.name}: ${errorText(error)}`, "log");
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
   /** The clip's cached loudness, keyed by its identity. */
   async storedLoudness(stored: StoredClip | undefined): Promise<{ key: string; levels: readonly number[] | undefined } | null> {
      const root = this.host.files.root;
      if (!stored || !/^[a-f0-9]{64}$/i.test(stored.identity) || !root) return null;
      return { key: stored.identity, levels: await this.loudnessCache(root).get(stored.identity) };
   }
   async storeLoudness(key: string, levels: readonly number[]): Promise<void> {
      const root = this.host.files.root;
      if (!root) return;
      const cache = this.loudnessCache(root);
      await this.host.files.safeDirectory(dirname(cache.file));
      if (root === this.host.files.root) await cache.set(key, levels);
   }
   async flush(): Promise<void> {
      await Promise.all([this.loudnessStore?.cache.flush(), this.killStore?.cache.flush()]);
   }
   private scheduleLoudnessFill(delay = 3000): void {
      if (!this.host.background) return;
      clearTimeout(this.loudnessFill);
      this.loudnessFill = setTimeout(
         () => void this.fillLoudness().catch((error: unknown) => this.host.warn(`Peak moments could not be prepared: ${errorText(error)}`, "log")),
         delay
      );
      this.loudnessFill.unref?.();
   }
   private async fillLoudness(): Promise<void> {
      const root = this.host.files.root;
      if (this.loudnessFilling || !root || !this.host.ready()) return;
      this.loudnessFilling = true;
      try {
         const cache = this.loudnessCache(root);
         const storedClips = new Map(this.host.metadata().clips.map((stored) => [stored.id, stored]));
         for (const clip of [...this.host.clips()].sort((a, b) => b.createdAt - a.createdAt)) {
            if (root !== this.host.files.root || !this.host.ready()) return;
            if (this.thumbnailJobs.size || this.thumbnailsRunning.size || this.stripJobs.size) {
               this.scheduleLoudnessFill();
               return;
            }
            const stored = storedClips.get(clip.id);
            if (!stored || this.host.merging.has(clip.id) || clip.originalMissing || !(clip.duration > 0) || this.loudnessFailed.has(stored.identity)) continue;
            if (await cache.has(stored.identity)) continue;
            const source = await this.host.files.resolve(stored);
            if (!source || root !== this.host.files.root) continue;
            try {
               await this.storeLoudness(stored.identity, clip.tracks.length ? await loudnessEnvelope(source, clip.duration, 240) : []);
            } catch (error) {
               this.loudnessFailed.add(stored.identity);
               this.host.warn(`Peak moments unavailable for ${clip.name}: ${errorText(error)}`, "log");
            }
         }
         if (root === this.host.files.root) await cache.retain(new Set(this.host.metadata().clips.map((stored) => stored.identity)));
         this.scheduleKillFill(0);
      } finally {
         this.loudnessFilling = false;
      }
   }

   private killCache(root: string): KillCache {
      if (this.killStore?.root !== root) this.killStore = { root, cache: new KillCache(join(root, ".acroclip", "thumbnails", "kills-v1.json")) };
      return this.killStore.cache;
   }
   /** Where the clip's best run of kills starts, searching the clip when that hasn't happened yet. */
   async killStreak(clip: Clip, stored: StoredClip, signal: AbortSignal): Promise<number | null> {
      const root = this.host.files.root;
      if (!root || clip.originalMissing || !showsSiege(clip)) return null;
      return bestStreak((await this.killCache(root).get(stored.identity)) ?? (await this.findKills(root, stored, signal)) ?? []);
   }
   private async findKills(root: string, stored: StoredClip, signal?: AbortSignal): Promise<readonly number[] | undefined> {
      for (;;) {
         await this.resumed;
         const { identity } = stored;
         const source = await this.host.files.resolve(stored);
         if (!source || root !== this.host.files.root) return undefined;
         if (this.thumbnailsPaused) continue;
         const lifetime = this.killLifetime.signal;
         const search = siegeKills(source, { signal: signal ? AbortSignal.any([signal, lifetime]) : lifetime });
         const released = search.catch(() => undefined);
         this.killSearches.add(released);
         try {
            const kills = await search;
            if (root !== this.host.files.root) return undefined;
            const cache = this.killCache(root);
            await this.host.files.safeDirectory(dirname(cache.file));
            await cache.set(identity, kills);
            return kills;
         } catch (error) {
            if (!lifetime.aborted || signal?.aborted) throw error;
         } finally {
            this.killSearches.delete(released);
         }
      }
   }
   private scheduleKillFill(delay: number): void {
      if (!this.host.background) return;
      clearTimeout(this.killFill);
      this.killFill = setTimeout(
         () => void this.fillKills().catch((error: unknown) => this.host.warn(`Kills could not be searched for: ${errorText(error)}`, "log")),
         delay
      );
      this.killFill.unref?.();
   }
   private async fillKills(): Promise<void> {
      const root = this.host.files.root;
      if (this.killFilling || !root || !this.host.ready()) return;
      this.killFilling = true;
      try {
         const cache = this.killCache(root);
         const storedClips = new Map(this.host.metadata().clips.map((stored) => [stored.id, stored]));
         for (const clip of this.host
            .clips()
            .filter(showsSiege)
            .sort((a, b) => b.createdAt - a.createdAt)) {
            const stored = storedClips.get(clip.id);
            if (!stored || this.host.merging.has(clip.id) || clip.originalMissing || !(clip.duration > 0) || this.killsFailed.has(stored.identity)) continue;
            if (await cache.has(stored.identity)) continue;
            if (root !== this.host.files.root || !this.host.ready()) return;
            if (this.host.capturing()) return this.scheduleKillFill(60_000);
            if (this.thumbnailJobs.size || this.thumbnailsRunning.size || this.stripJobs.size || this.loudnessFilling) return this.scheduleKillFill(3000);
            try {
               await this.findKills(root, stored);
            } catch (error) {
               this.killsFailed.add(stored.identity);
               this.host.warn(`Kills could not be found in ${clip.name}: ${errorText(error)}`, "log");
            }
         }
         if (root === this.host.files.root) await cache.retain(new Set(this.host.metadata().clips.map((stored) => stored.identity)));
      } finally {
         this.killFilling = false;
      }
   }
}
