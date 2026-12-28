import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { masterTracks } from "../shared/source-tracks";
import type { SourceTrack } from "../shared/source-tracks";
import type { Clip, Job, TrimResult } from "../shared/types";
import type { SharePart } from "./collection-jobs";
import type { Metadata, StoredClip, StoredFile, StoredShare } from "./collection-metadata";
import {
   asideName,
   fileIdentity,
   keepOriginal,
   linkWithoutOverwrite,
   missingFile,
   moveWithoutOverwrite,
   normal,
   pathExists,
   replaceFile,
   safeRelative,
} from "./file-ops";
import { probe } from "./media";
import { separableSources } from "./source-tracks";
import { packetsAround, planTrim, probeTrimSource, untrimmable, writeSound, writeTrim } from "./trim";
import { libraryMessages } from "./library-messages";
import { errorMessage, errorText } from "./error-message";

const untrimmedName = z.string().regex(/^(?!\.\.?$)[^\\/]+$/);
export const untrimmedSchema = z.object({
   file: untrimmedName,
   identity: z.string(),
   duration: z.number().positive(),
   start: z.number().nonnegative(),
   end: z.number().positive(),
   trimmedAt: z.number(),
   // The recording's tracks and the sources left out of the clip, when it doesn't have them all.
   sound: z
      .object({
         tracks: z.array(z.object({ index: z.number().int().nonnegative(), title: z.string(), codec: z.string() })),
         off: z.array(z.number().int().nonnegative()).min(1),
      })
      .optional(),
});
type Untrimmed = z.infer<typeof untrimmedSchema>;
// Written before a trim swaps files, so a crash midway can be finished or undone on the next open.
export const swapSchema = z.object({
   clipId: z.string(),
   clip: z.string(),
   staged: z.string(),
   /** Where the clip's previous file waits while the trim takes its place. */
   aside: z.string().optional(),
   createdUntrimmed: untrimmedName.optional(),
   releasedUntrimmed: untrimmedName.optional(),
   after: untrimmedSchema.optional(),
   staleShareables: z.array(z.string()),
});
type Swap = z.infer<typeof swapSchema>;

/** Seconds into the clip of the frame picked as thumbnail, unless a trim cropped it off. */
export function coverAt({ cover, identity, untrimmed }: StoredClip): number | undefined {
   if (!cover) return undefined;
   if (cover.identity === identity) return cover.at;
   if (!untrimmed || cover.identity !== untrimmed.identity) return undefined;
   const at = cover.at - untrimmed.start;
   return at >= 0 && cover.at <= untrimmed.end ? at : undefined;
}

/** Lets go of the untrimmed recording. Shared parts were picked on its timeline and tracks, so they move to the clip's own. */
export function releaseUntrimmed(stored: StoredClip): void {
   const { start: from = 0, sound } = stored.untrimmed ?? {};
   // A clip with sources left out has its video first, then Master, then the sources that stayed.
   const moved = sound?.tracks.slice(1).filter((track) => !sound.off.includes(track.index));
   for (const { part } of stored.shareables) {
      if (!part) continue;
      Object.assign(part, { start: part.start - from, end: part.end - from });
      if (moved)
         part.without = part.without?.flatMap((source) => {
            const position = moved.findIndex((track) => track.index === source.index);
            return position < 0 ? [] : [{ ...source, index: position + 2 }];
         });
   }
   const cover = coverAt(stored);
   stored.cover = cover === undefined ? undefined : { identity: stored.identity, at: cover };
   stored.untrimmed = undefined;
}

type TrimRange = { start: number; end: number };
/** What a clip shows and which sources it leaves out, all on its untrimmed recording. */
type TrimState = TrimRange & { off: readonly number[] };
const newlyOff = (before: readonly number[], after: readonly number[]) => after.filter((index) => !before.includes(index));

export interface JobControl {
   id: string;
   signal: AbortSignal;
   update(change: Partial<Job>): void;
}
export type JobLane = "encode" | "trim";
export interface JobSpec {
   clipId: string;
   kind: Job["kind"];
   lane: JobLane;
   message: string;
   update?: boolean;
   automatic?: boolean;
   label: string;
   outcome: string;
}

/** What trims need from the collection that owns the clips. */
interface TrimHost {
   root(): string;
   metadata(): Metadata;
   clips(): readonly Clip[];
   metadataWritable(): boolean;
   /** Open, scanned and without pending jobs. */
   idle(): boolean;
   stored(id: string): StoredClip;
   visible(id: string): Clip;
   resolveFile(file: StoredFile): Promise<string | undefined>;
   changeFiles<T>(action: () => Promise<T>): Promise<T>;
   writeMetadata(): Promise<void>;
   safeDirectory(path: string): Promise<void>;
   warn(text: string, level?: "log" | "warning" | "error"): void;
   log(text: string): void;
   runJob(spec: JobSpec, work: (job: JobControl) => Promise<void>): Promise<void>;
   encodeShareable(
      original: string,
      temporary: string,
      targetMB: number,
      name: string,
      signal: AbortSignal,
      onProgress: (progress: number, adjusting: boolean) => void,
      part?: SharePart
   ): Promise<void>;
   /** Keeps the scan from treating a file being written as a clip, until the returned release runs. */
   claimOutput(path: string): () => void;
   threads(): number;
}

/** What a new video cut from `stored` starts out with. The person has seen it, since they made it. */
export function cutRecord(stored: StoredClip) {
   const now = Date.now();
   return {
      source: stored.source,
      ...(stored.application ? { application: { ...stored.application } } : {}),
      ...(stored.capture ? { capture: { ...stored.capture } } : {}),
      ...(stored.recorder ? { recorder: stored.recorder } : {}),
      createdAt: stored.createdAt,
      categories: [...stored.categories],
      ...(stored.notes ? { notes: stored.notes } : {}),
      viewedAt: now,
      watchedAt: now,
      editedAt: now,
   };
}

/**
 * Trims a clip in place, keeping its first recording in `.acroclip/untrimmed` so a later trim can widen it again,
 * and keeps the clip's shareables in step with the trim.
 */
export class ClipTrims {
   private readonly host: TrimHost;
   /** Measured sources by the identity of their file. */
   private readonly measured = new Map<string, Promise<SourceTrack[]>>();
   constructor(host: TrimHost) {
      this.host = host;
   }

   /** The file a trim works from: the untrimmed recording, or the clip itself before its first trim. */
   private async recording(stored: StoredClip): Promise<{ path: string; identity: string } | undefined> {
      const kept = stored.untrimmed;
      const untrimmed = kept && (await this.verified(kept));
      if (untrimmed) return { path: untrimmed, identity: kept.identity };
      const path = await this.host.resolveFile(stored);
      return path ? { path, identity: stored.identity } : undefined;
   }
   private measure({ path, identity }: { path: string; identity: string }): Promise<SourceTrack[]> {
      const known = this.measured.get(identity);
      if (known) return known;
      const metadataFolder = join(this.host.root(), ".acroclip");
      const sources = this.host
         .safeDirectory(metadataFolder)
         .then(() => probe(path))
         .then(({ tracks }) => separableSources(path, tracks, join(metadataFolder, `trim-${randomUUID()}`)));
      this.measured.set(identity, sources);
      sources.catch(() => this.measured.delete(identity));
      if (this.measured.size > 64) this.measured.delete(this.measured.keys().next().value!);
      return sources;
   }
   /** The sources a trim of this clip can leave out, on its untrimmed recording. Empty when they can't be told apart safely. */
   async sources(id: string): Promise<SourceTrack[]> {
      const recording = await this.recording(this.host.stored(id));
      return recording ? this.measure(recording) : [];
   }
   private async separate(recording: { path: string; identity: string }, off: readonly number[]): Promise<{ sources: SourceTrack[]; kept: SourceTrack[] }> {
      const sources = await this.measure(recording);
      if (off.some((index) => !sources.some((source) => source.index === index)))
         throw new Error("This clip's audio tracks changed since it opened. Open it again, then trim.");
      return { sources, kept: sources.filter((source) => !off.includes(source.index)) };
   }
   /** Where a shared part comes from and what it sounds like. It leaves out what the clip does, unless `off` says otherwise. */
   async sharePart(id: string, { start, end, off }: TrimRange & { off?: readonly number[] | undefined }): Promise<SharePart> {
      const stored = this.host.stored(id);
      const recording = await this.recording(stored);
      // Without its untrimmed recording, a clip has another timeline than the one the part was picked on.
      if (!recording || (stored.untrimmed && recording.identity !== stored.untrimmed.identity)) throw new Error(libraryMessages.clipChanged);
      const without = off ?? stored.untrimmed?.sound?.off ?? [];
      const part = { start, end, source: recording.path };
      if (!without.length) return part;
      const { sources } = await this.separate(recording, without);
      return {
         ...part,
         sound: masterTracks(sources, without),
         without: sources.flatMap(({ index, title }) => (without.includes(index) ? [{ index, title }] : [])),
      };
   }

   /** `off` lists the sources to leave out, by their track in the untrimmed recording. */
   async trim(id: string, start: number, end: number, mode: "copy" | "replace", off: readonly number[] = []): Promise<TrimResult | null> {
      const host = this.host;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw new Error("Choose a part of the clip to keep.");
      if (!host.metadataWritable()) throw new Error(libraryMessages.locked);
      if (host.visible(id).originalMissing) throw new Error(libraryMessages.originalMissing);
      host.stored(id).editedAt ??= Date.now();
      await host.writeMetadata();
      let result: TrimResult | null = null;
      let states: { before: TrimState; after: TrimState } | undefined;
      const outcome = mode === "copy" ? "Trimmed copy saved" : "Clip trimmed";
      await host.runJob({ clipId: id, kind: "trim", lane: "trim", message: "Waiting to trim", label: "Trimming clip", outcome }, async (job) => {
         const work = join(host.root(), ".acroclip", `trim-${job.id}`);
         let staged: string | undefined;
         let release: (() => void) | undefined;
         const { signal } = job;
         const began = performance.now();
         try {
            signal.throwIfAborted();
            job.update({ state: "running", message: "Trimming clip" });
            const stored = host.stored(id);
            const original = await host.resolveFile(stored);
            if (!original) throw new Error(libraryMessages.clipChanged);
            const identity = stored.identity;
            const before = stored.untrimmed;
            const untrimmed = before && (await this.verified(before));
            const sourcePath = untrimmed ?? original;
            if (before && !untrimmed && (off.length || before.sound)) {
               // The sources were picked on a recording that's gone, and its tracks may not be the clip's.
               await host.changeFiles(async () => releaseUntrimmed(host.stored(id)));
               throw new Error("The untrimmed recording is gone, so trimming starts from the clip as it is now. Check the trim and save again.");
            }
            const source = await probeTrimSource(sourcePath, signal);
            const chosen = off.length ? await this.separate({ path: sourcePath, identity: untrimmed ? before!.identity : identity }, off) : undefined;
            if (chosen && !chosen.kept.length) throw new Error("Keep at least one audio source.");
            const sound = chosen && { master: masterTracks(chosen.sources, off), kept: chosen.kept.map((track) => track.index) };
            staged = join(dirname(original), `.acroclip-trim-${job.id}${extname(original)}`);
            release = host.claimOutput(staged);
            const frameRate = source.streams.find((stream) => stream.type === "video" && !stream.attachedPicture)?.frameRate || 30;
            const whole = start <= 0.5 / frameRate && end >= source.duration - 0.5 / frameRate;
            let range: TrimRange = { start: 0, end: source.duration };
            let extended = 0;
            const onProgress = (progress: number) => job.update({ progress, message: progress >= 0.92 ? "Checking trim" : "Trimming clip" });
            const requireSpace = async (seconds: number) => {
               const size = (await stat(sourcePath)).size;
               const needed = BigInt(Math.ceil((size * seconds) / Math.max(source.duration, 0.001))) + 128n * 1024n * 1024n;
               const space = await statfs(dirname(original), { bigint: true })
                  .then((value) => value.bavail * value.bsize)
                  .catch(() => undefined);
               if (space !== undefined && space < needed) throw new Error("There isn't enough free space to trim this clip. Free some up and try again.");
            };
            if (whole && sound) {
               const problem = untrimmable(source);
               if (problem) throw new Error(problem);
               await requireSpace(source.duration);
               await writeSound(source, sound, staged, { signal, onProgress });
            } else if (whole) {
               if (!untrimmed) throw new Error("Move a handle to choose what to keep.");
               await linkWithoutOverwrite(untrimmed, staged);
            } else {
               const [startPackets, endPackets] = await Promise.all([packetsAround(source, start, signal), packetsAround(source, end, signal)]);
               const plan = planTrim(source, start, end, startPackets, endPackets);
               if (plan.kind === "unsupported") throw new Error(plan.reason);
               await requireSpace(plan.end - plan.start);
               await host.safeDirectory(join(host.root(), ".acroclip"));
               await mkdir(work, { recursive: true });
               await writeTrim(source, plan, staged, work, {
                  signal,
                  threads: host.threads(),
                  onProgress,
                  sound,
               });
               range = { start: plan.start, end: plan.end };
               extended = plan.extended;
            }
            signal.throwIfAborted();
            const cut = performance.now();
            const output = staged;
            const restored = whole && !sound;
            const kept: Untrimmed | undefined = restored
               ? undefined
               : {
                    file: before?.file ?? "",
                    identity: untrimmed ? before!.identity : identity,
                    duration: source.duration,
                    ...range,
                    trimmedAt: Date.now(),
                    ...(sound ? { sound: { tracks: (await probe(sourcePath)).tracks, off: [...off] } } : {}),
                 };
            const removed = newlyOff((untrimmed ? before?.sound?.off : undefined) ?? [], off);
            const clipId = await host.changeFiles(async () => {
               const current = await host.resolveFile(host.stored(id));
               if (
                  !current ||
                  normal(current) !== normal(original) ||
                  host.stored(id).identity !== identity ||
                  host.stored(id).untrimmed?.file !== before?.file
               )
                  throw new Error("The clip changed while it was being trimmed, so it was left as it is. Try again.");
               // Its recording is gone, so this trim starts over from the clip as it is.
               if (before && !untrimmed) releaseUntrimmed(host.stored(id));
               if (mode === "copy") return this.publishCopy(id, original, output, range, untrimmed ? kept : undefined);
               await this.swap(host.stored(id), original, output, {
                  after: kept,
                  create: !untrimmed,
                  release: restored ? before?.file : undefined,
                  removed,
               });
               return id;
            });
            result = { clipId, restored: restored && mode === "replace", extended, start: range.start };
            const seconds = (from: number, to: number) => `${((to - from) / 1000).toFixed(1)} s`;
            host.log(
               `trim: ${mode} of ${source.duration.toFixed(1)} s took ${seconds(began, performance.now())} (cut ${seconds(began, cut)}, files and library ${seconds(cut, performance.now())})`
            );
            if (mode === "replace")
               states = {
                  before:
                     untrimmed && before ? { start: before.start, end: before.end, off: before.sound?.off ?? [] } : { start: 0, end: source.duration, off: [] },
                  after: { ...range, off },
               };
            job.update({ state: "complete", progress: 1, message: outcome });
         } catch (error) {
            job.update({
               state: signal.aborted ? "cancelled" : "failed",
               message: signal.aborted ? "Trim canceled. The clip is unchanged." : errorMessage(error),
            });
         } finally {
            if (staged) await rm(staged, { force: true }).catch(() => undefined);
            release?.();
            await rm(work, { recursive: true, force: true }).catch(() => undefined);
         }
      });
      if (states) void this.syncShareables(id, states.before, states.after);
      return result;
   }

   private get directory(): string {
      return join(this.host.root(), ".acroclip", "untrimmed");
   }
   path(file: string): string {
      return join(this.directory, file);
   }
   record(stored: StoredClip): Pick<Clip, "untrimmed"> {
      const kept = stored.untrimmed;
      if (!kept) return {};
      const { file, duration, start, end, sound } = kept;
      return { untrimmed: { path: this.path(file), duration, start, end, ...(sound ? { sound } : {}) } };
   }
   /** The untrimmed recording to delete along with `stored`, unless another clip still uses it. */
   async releasedBy(stored: StoredClip): Promise<string | undefined> {
      const kept = stored.untrimmed;
      if (!kept || this.host.metadata().clips.some((clip) => clip !== stored && clip.untrimmed?.file === kept.file)) return undefined;
      return this.verified(kept);
   }
   /** Tells which untrimmed recordings are still on disk. When the folder can't be read, none are given up. */
   async kept(): Promise<(file: string) => boolean> {
      try {
         const files = new Set((await readdir(this.directory)).map(normal));
         return (file) => files.has(normal(file));
      } catch (error) {
         const gone = missingFile(error);
         return () => !gone;
      }
   }

   private inUse(file: string): boolean {
      const metadata = this.host.metadata();
      return (
         metadata.clips.some((clip) => clip.untrimmed?.file === file) ||
         (metadata.swaps ?? []).some((swap) => swap.createdUntrimmed === file || swap.after?.file === file || swap.releasedUntrimmed === file)
      );
   }
   private async verified(kept: Untrimmed): Promise<string | undefined> {
      const path = this.path(kept.file);
      try {
         return (await fileIdentity(path)) === kept.identity ? path : undefined;
      } catch (error) {
         if (!missingFile(error)) throw error;
         return undefined;
      }
   }
   private async publishBeside(original: string, output: string): Promise<{ destination: string; name: string }> {
      const stem = basename(original, extname(original));
      for (let attempt = 1; attempt <= 99; attempt++) {
         const name = `${stem} (Trim${attempt > 1 ? ` ${attempt}` : ""})`;
         const destination = join(dirname(original), `${name}${extname(original)}`);
         try {
            await moveWithoutOverwrite(output, destination);
            return { destination, name };
         } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
         }
      }
      throw new Error("Too many trimmed copies of this clip share a name. Rename one and try again.");
   }
   private async publishCopy(id: string, original: string, output: string, range: TrimRange, untrimmed: Untrimmed | undefined): Promise<string> {
      const stored = this.host.stored(id);
      const { destination, name } = await this.publishBeside(original, output);
      const copy: StoredClip = {
         id: randomUUID(),
         relativePath: relative(this.host.root(), destination),
         absolutePath: destination,
         identity: await fileIdentity(destination),
         name,
         ...cutRecord(stored),
         shareables: [],
         ...(untrimmed ? { untrimmed } : {}),
      };
      if (untrimmed) copy.cover = stored.cover && { ...stored.cover };
      else if (stored.cover && stored.cover.at >= range.start && stored.cover.at < range.end)
         copy.cover = { identity: copy.identity, at: stored.cover.at - range.start };
      this.host.metadata().clips.push(copy);
      return copy.id;
   }
   /**
    * Puts `staged` in place of the clip's file. A first trim keeps the original in the untrimmed folder,
    * and a restore lets go of it. The journal entry lets the next open finish or undo a swap a crash interrupted.
    */
   private async swap(
      stored: StoredClip,
      clipPath: string,
      staged: string,
      change: { after: Untrimmed | undefined; create: boolean; release: string | undefined; removed: readonly number[] }
   ): Promise<void> {
      const host = this.host;
      const after = change.after && { ...change.after };
      let created: string | undefined;
      if (change.create && after) {
         await host.safeDirectory(this.directory);
         created = await this.newName(clipPath);
         after.file = created;
      }
      // A shareable of one part shows what was picked, whatever the clip is trimmed to later. It still loses a source the clip loses.
      const outdated = ({ part }: StoredShare) => !part || newlyOff(part.without?.map((source) => source.index) ?? [], change.removed).length > 0;
      const stale = stored.shareables.filter((share) => !share.stale && outdated(share)).map((share) => share.id);
      const aside = asideName(clipPath);
      const swap: Swap = {
         clipId: stored.id,
         clip: relative(host.root(), clipPath),
         staged: relative(host.root(), staged),
         aside: relative(host.root(), aside),
         ...(created ? { createdUntrimmed: created } : {}),
         ...(change.release ? { releasedUntrimmed: change.release } : {}),
         ...(after ? { after } : {}),
         staleShareables: stale,
      };
      for (const share of stored.shareables) if (stale.includes(share.id)) share.stale = true;
      host.metadata().swaps = [...(host.metadata().swaps ?? []), swap];
      try {
         await host.writeMetadata();
         if (created) await keepOriginal(clipPath, this.path(created));
         await replaceFile(staged, clipPath, aside);
      } catch (error) {
         await this.undoSwap(swap);
         await host.writeMetadata().catch((failure: unknown) => host.warn(`Couldn't store an undone trim: ${errorText(failure)}`, "log"));
         const code = (error as NodeJS.ErrnoException).code ?? "";
         throw new Error(
            ["EPERM", "EBUSY", "EACCES"].includes(code)
               ? "The clip is open in another app, so it was kept as it is. Close it there, then trim again."
               : code === "ENOSPC"
                 ? "Not enough free storage to keep the untrimmed recording, so the clip was kept as it is."
                 : `The clip couldn't be replaced, so it was kept as it is. ${errorMessage(error)}`,
            { cause: error }
         );
      }
      await this.finishSwap(swap);
   }
   private async newName(clipPath: string): Promise<string> {
      const stem = basename(clipPath, extname(clipPath)).slice(0, 150);
      for (let stamp = Date.now(); ; stamp++) {
         const name = `${stem} (${stamp})${extname(clipPath)}`;
         if (!this.inUse(name) && !(await pathExists(this.path(name)))) return name;
      }
   }
   /** Whether the clip is still the file from before the swap, as when the journal outlived a trim that was called off. */
   private async neverSwapped(swap: Swap): Promise<boolean> {
      if (swap.createdUntrimmed && (await pathExists(this.path(swap.createdUntrimmed)))) return false;
      const stored = this.host.metadata().clips.find((clip) => clip.id === swap.clipId);
      const path = resolve(this.host.root(), swap.clip);
      return !!stored && (await pathExists(path)) && (await fileIdentity(path)) === stored.identity;
   }
   private async undoSwap(swap: Swap): Promise<void> {
      const root = this.host.root();
      const metadata = this.host.metadata();
      const clipPath = resolve(root, swap.clip);
      if (swap.aside && !(await pathExists(clipPath)) && (await pathExists(resolve(root, swap.aside)))) await rename(resolve(root, swap.aside), clipPath);
      if (swap.createdUntrimmed) {
         const kept = this.path(swap.createdUntrimmed);
         if (await pathExists(kept)) {
            if (!(await pathExists(clipPath))) await rename(kept, clipPath);
            else if ((await fileIdentity(kept)) === (await fileIdentity(clipPath))) await rm(kept, { force: true });
         }
      }
      await rm(resolve(root, swap.staged), { force: true });
      const stored = metadata.clips.find((clip) => clip.id === swap.clipId);
      for (const share of stored?.shareables ?? []) if (swap.staleShareables.includes(share.id)) share.stale = undefined;
      metadata.swaps = metadata.swaps?.filter((entry) => entry !== swap);
   }
   private async finishSwap(swap: Swap): Promise<void> {
      const root = this.host.root();
      const metadata = this.host.metadata();
      const stored = metadata.clips.find((clip) => clip.id === swap.clipId);
      const clipPath = resolve(root, swap.clip);
      if (stored) {
         stored.relativePath = swap.clip;
         stored.absolutePath = clipPath;
         stored.identity = await fileIdentity(clipPath);
         stored.untrimmed = swap.after;
         stored.preview = undefined;
         stored.previewUnavailable = undefined;
      }
      metadata.swaps = metadata.swaps?.filter((entry) => entry !== swap);
      if (swap.aside) await rm(resolve(root, swap.aside), { force: true }).catch(() => undefined);
      if (swap.releasedUntrimmed && !this.inUse(swap.releasedUntrimmed)) await rm(this.path(swap.releasedUntrimmed), { force: true });
   }
   /** Finishes or undoes swaps a crash interrupted, then drops shareables that were waiting for an update that can no longer happen. */
   async recover(): Promise<void> {
      const host = this.host;
      if (!host.metadataWritable()) return;
      const metadata = host.metadata();
      const swaps = metadata.swaps ?? [];
      const stale = metadata.clips.some((clip) => clip.shareables.some((share) => share.stale));
      if (!swaps.length && !stale) return;
      for (const swap of [...swaps]) {
         try {
            if (!safeRelative(swap.clip) || !safeRelative(swap.staged) || (swap.aside !== undefined && !safeRelative(swap.aside)))
               metadata.swaps = metadata.swaps?.filter((entry) => entry !== swap);
            else if ((await pathExists(resolve(host.root(), swap.staged))) || (await this.neverSwapped(swap))) await this.undoSwap(swap);
            else await this.finishSwap(swap);
         } catch (error) {
            host.warn(`Couldn't finish an interrupted trim: ${errorText(error)}`, "log");
         }
      }
      for (const clip of metadata.clips) {
         if (!clip.shareables.some((share) => share.stale)) continue;
         for (const share of clip.shareables.filter((entry) => entry.stale && safeRelative(entry.relativePath)))
            await rm(resolve(host.root(), share.relativePath), { force: true }).catch(() => undefined);
         clip.shareables = clip.shareables.filter((share) => !share.stale);
      }
      await host.writeMetadata();
   }
   /** Brings a clip's shareables up to its new trim: a cut when only the range got narrower, otherwise a new encode. */
   private syncShareables(id: string, before: TrimState, after: TrimState): Promise<void> {
      const host = this.host;
      const count =
         host
            .metadata()
            .clips.find((clip) => clip.id === id)
            ?.shareables.filter((share) => share.stale).length ?? 0;
      if (!count) return Promise.resolve();
      const noun = count === 1 ? "shareable" : "shareables";
      const spec: JobSpec = {
         clipId: id,
         kind: "shareable",
         update: true,
         automatic: true,
         lane: "encode",
         message: "Waiting to update shareables",
         label: `Trimming ${noun}`,
         outcome: `${noun[0]!.toUpperCase()}${noun.slice(1)} trimmed`,
      };
      return host.runJob(spec, async (job) => {
         const { signal } = job;
         const work = join(host.root(), ".acroclip", `sync-${job.id}`);
         const temporaryFiles: string[] = [];
         const releases: Array<() => void> = [];
         try {
            job.update({ state: "running", message: "Updating shareables" });
            // Parts go last. One can show footage the clip no longer has, and then it's dropped along with whatever still waits.
            const stale = host
               .stored(id)
               .shareables.filter((share) => share.stale)
               .sort((a, b) => Number(!!a.part) - Number(!!b.part));
            const removed = newlyOff(before.off, after.off);
            const sameSound = !removed.length && before.off.length === after.off.length;
            const same = sameSound && Math.abs(after.start - before.start) < 0.001 && Math.abs(after.end - before.end) < 0.001;
            const inside = sameSound && after.start >= before.start - 0.001 && after.end <= before.end + 0.001;
            for (const [index, share] of stale.entries()) {
               signal.throwIfAborted();
               const progress = (fraction: number, text = "Updating shareables") =>
                  job.update({ progress: Math.min(0.99, (index + fraction) / stale.length), message: text });
               const path = await host.resolveFile(share);
               if (!path) throw new Error(libraryMessages.shareableChanged);
               const temporary = join(dirname(path), `.acroclip-${job.id}-${index}.mp4`);
               temporaryFiles.push(temporary);
               releases.push(host.claimOutput(temporary));
               let part: SharePart | undefined;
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
                     host.warn(`Encoding a shareable again instead of cutting it: ${errorText(error)}`, "log");
                     return false;
                  });
               if (!ready) {
                  await rm(temporary, { force: true });
                  if (share.part) {
                     part = await this.sharePart(id, {
                        ...share.part,
                        off: [...new Set([...(share.part.without?.map((source) => source.index) ?? []), ...removed])],
                     });
                     if (part.start < -0.05 || part.end > (await probe(part.source!)).duration + 0.05)
                        throw new Error("It shows footage the clip no longer has.");
                  }
                  const original = part?.source ?? (await host.resolveFile(host.stored(id)));
                  if (!original) throw new Error(libraryMessages.clipChanged);
                  await host.encodeShareable(
                     original,
                     temporary,
                     share.targetMB,
                     `${job.id}-${index}`,
                     signal,
                     (fraction, adjusting) => progress(fraction, adjusting ? "Adjusting to fit size limit" : "Updating shareables"),
                     part
                  );
               }
               await host.changeFiles(async () => {
                  const current = host.stored(id).shareables.find((entry) => entry.id === share.id);
                  if (!current?.stale) return;
                  if (!same) await replaceFile(temporary, path);
                  current.identity = await fileIdentity(path);
                  current.size = (await stat(path)).size;
                  current.relativePath = relative(host.root(), path);
                  current.absolutePath = path;
                  current.stamp = undefined;
                  current.stale = undefined;
                  if (part && current.part) current.part.without = part.without;
               });
            }
            job.update({ state: "complete", progress: 1, message: "Shareables updated" });
         } catch (error) {
            await this.dropStaleShareables(id).catch((failure: unknown) => host.warn(`Couldn't remove outdated shareables: ${errorText(failure)}`, "log"));
            job.update({
               state: signal.aborted ? "cancelled" : "failed",
               message: signal.aborted
                  ? "Shareable update canceled. Create it again to share the trim."
                  : `Couldn't update the shareable. ${errorMessage(error)}`,
            });
         } finally {
            await Promise.all(temporaryFiles.map((path) => rm(path, { force: true }).catch(() => undefined)));
            for (const release of releases) release();
            await rm(work, { recursive: true, force: true }).catch(() => undefined);
         }
      });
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
      await writeTrim(source, plan, output, work, {
         signal,
         onProgress,
         threads: this.host.threads(),
         maxBitrate: (targetMB * 8_000_000) / Math.max(0.1, plan.end - plan.start),
      });
      return (await stat(output)).size <= Math.floor(targetMB * 1_000_000);
   }
   private async dropStaleShareables(id: string): Promise<void> {
      const host = this.host;
      const stored = host.metadata().clips.find((clip) => clip.id === id);
      if (!stored?.shareables.some((share) => share.stale)) return;
      await host.changeFiles(async () => {
         for (const share of stored.shareables.filter((entry) => entry.stale)) {
            const path = await host.resolveFile(share);
            if (path) await rm(path, { force: true });
         }
         stored.shareables = stored.shareables.filter((share) => !share.stale);
      });
   }
   /** Removes untrimmed recordings and shareables nobody used for `days`, and untrimmed files no clip needs. */
   async cleanUp(days: number | null, now = Date.now()): Promise<void> {
      const host = this.host;
      if (days === null || !host.idle()) return;
      const cutoff = now - days * 86_400_000;
      const directory = this.directory;
      const visible = new Map(host.clips().map((clip) => [clip.id, clip]));
      const expiredShare = (stored: StoredClip, share: StoredClip["shareables"][number]) => {
         const clip = visible.get(stored.id);
         return !!clip && !clip.originalMissing && !clip.availability && !share.stale && (share.usedAt ?? share.createdAt) < cutoff;
      };
      const orphans = async () =>
         (await readdir(directory).catch(() => [] as string[])).filter((name) => {
            const made = Number(/\((\d{13})\)\.[^.]+$/.exec(name)?.[1]);
            return !this.inUse(name) && Number.isFinite(made) && made < cutoff;
         });
      const due =
         host
            .metadata()
            .clips.some(
               (stored) => (stored.untrimmed && stored.untrimmed.trimmedAt < cutoff) || stored.shareables.some((share) => expiredShare(stored, share))
            ) || (await orphans()).length > 0;
      if (!due) return;
      await host.changeFiles(async () => {
         for (const stored of host.metadata().clips) {
            if (stored.untrimmed && stored.untrimmed.trimmedAt < cutoff) releaseUntrimmed(stored);
            for (const share of stored.shareables.filter((entry) => expiredShare(stored, entry))) {
               const path = await host.resolveFile(share);
               if (path) await rm(path, { force: true });
               stored.shareables = stored.shareables.filter((entry) => entry !== share);
            }
         }
         for (const name of await orphans()) await rm(join(directory, name), { force: true });
      });
   }
}
