import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, relative } from "node:path";
import type { Job } from "../shared/types";
import type { JobControl, JobLane, JobSpec } from "./clip-trims";
import type { CollectionFiles } from "./collection-files";
import type { MetadataStore } from "./collection-metadata";
import { fileIdentity, moveWithoutOverwrite } from "./file-ops";
import { encodeShareable, probe } from "./media";
import { libraryMessages } from "./library-messages";
import { errorMessage } from "./error-message";

const leftover = /^(trim-|sync-|shareable-|pass-|merge-)[\da-f]{8}-[\da-f]{4}-/i;

/** Removes what a trim, shareable or merge was working with in the `.acroclip` folder when AcroClip was closed or crashed midway. */
export async function clearJobLeftovers(directory: string): Promise<void> {
   const names = await readdir(directory).catch(() => [] as string[]);
   await Promise.all(
      names.filter((name) => leftover.test(name)).map((name) => rm(join(directory, name), { recursive: true, force: true }).catch(() => undefined))
   );
}

const pendingStates: ReadonlySet<Job["state"]> = new Set(["queued", "running"]);

/** Shareable and trim jobs, with their progress kept for the activity list. */
export class JobRunner {
   jobs: Job[] = [];
   private controllers = new Map<string, AbortController>();
   private lanes: Record<JobLane, Promise<void>> = { encode: Promise.resolve(), trim: Promise.resolve() };
   private clipJobs = new Map<string, Promise<void>>();
   private readonly onUpdate: (job: Job) => void;
   constructor(onUpdate: (job: Job) => void) {
      this.onUpdate = onUpdate;
   }

   get pending(): Job[] {
      return this.jobs.filter((job) => pendingStates.has(job.state));
   }
   busy(clipId: string): boolean {
      return this.jobs.some((job) => job.clipId === clipId && pendingStates.has(job.state));
   }
   cancel(id: string): void {
      this.controllers.get(id)?.abort();
   }
   /** Resolves once a moment passes with no job queued or running. */
   async settled(): Promise<void> {
      while (this.pending.length) await this.current();
   }
   /** The jobs queued or running now, including the ones they wait for. */
   current(): Promise<unknown> {
      return Promise.all([...Object.values(this.lanes), ...this.clipJobs.values()]);
   }

   /**
    * Runs `work` once the clip's earlier jobs are done and its lane is free. Trims and encodes use separate lanes,
    * so a quick trim never waits behind another clip's shareable, while one clip's jobs still run in the order they came in.
    */
   run(spec: JobSpec, work: (job: JobControl) => Promise<void>, id: string = randomUUID()): Promise<void> {
      const job: Job = {
         id,
         clipId: spec.clipId,
         kind: spec.kind,
         ...(spec.update ? { update: true } : {}),
         ...(spec.automatic ? { automatic: true } : {}),
         state: "queued",
         progress: 0,
         message: spec.message,
         label: spec.label,
         outcome: spec.outcome,
      };
      const finished = this.jobs.filter((entry) => !pendingStates.has(entry.state));
      if (finished.length > 20) {
         const dropped = new Set(finished.slice(0, -20));
         this.jobs = this.jobs.filter((entry) => !dropped.has(entry));
      }
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      this.jobs.push(job);
      this.update(job, {});
      const operation = (this.clipJobs.get(spec.clipId) ?? Promise.resolve())
         .then(() => {
            const turn = this.lanes[spec.lane].then(() => work({ id: job.id, signal: controller.signal, update: (change) => this.update(job, change) }));
            this.lanes[spec.lane] = turn.catch(() => undefined);
            return turn;
         })
         .finally(() => this.controllers.delete(job.id));
      const settled = operation.catch(() => undefined);
      this.clipJobs.set(spec.clipId, settled);
      void settled.then(() => {
         if (this.clipJobs.get(spec.clipId) === settled) this.clipJobs.delete(spec.clipId);
      });
      return operation;
   }
   private update(job: Job, change: Partial<Job>): void {
      Object.assign(job, change);
      this.onUpdate({ ...job });
   }
}

interface ShareableHost {
   files: CollectionFiles;
   store: MetadataStore;
   jobs: JobRunner;
   threads(): number;
   /** Keeps a scan from clearing away a file being written, until the returned release runs. */
   claimOutput(path: string): () => void;
   /** Shows a shareable that was published at `path`, and stores it. */
   scan(path: string): Promise<unknown>;
}

/** The seconds to share, from `source` when the clip is trimmed and the part was picked on its untrimmed recording. */
export interface SharePart {
   start: number;
   end: number;
   source?: string | undefined;
   /** The tracks of `source` to mix, when some sources are left out. */
   sound?: number[];
   without?: { index: number; title: string }[];
}

/** Size-limited copies of clips, made in the `shareables` folder AcroClip owns. */
export class Shareables {
   private readonly host: ShareableHost;
   /** Shareables AcroClip started by itself, which a clip being merged may cancel. */
   private automatic = new Set<string>();
   constructor(host: ShareableHost) {
      this.host = host;
   }

   isAutomatic(jobId: string): boolean {
      return this.automatic.has(jobId);
   }

   /** Queues a shareable of the clip at `relativePath` and settles when it's done, failed or cancelled. */
   create(id: string, relativePath: string, targetMB: number, automatic: boolean, part?: SharePart): Promise<void> {
      const { files, store, jobs } = this.host;
      const jobId = randomUUID();
      if (automatic) this.automatic.add(jobId);
      return jobs.run(
         {
            clipId: id,
            kind: "shareable",
            lane: "encode",
            message: "Waiting to create shareable",
            label: "Creating shareable",
            outcome: "Shareable created",
            automatic,
         },
         async (job) => {
            let temporary: string | undefined;
            let release: (() => void) | undefined;
            try {
               job.signal.throwIfAborted();
               job.update({ state: "running", message: "Creating shareable" });
               const original = await files.resolve(store.stored(id));
               if (!original) throw new Error(libraryMessages.clipChanged);
               const sharesRoot = join(files.root, "shareables");
               const existing = await stat(sharesRoot).then(
                  () => true,
                  (error: unknown) => {
                     if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                     return false;
                  }
               );
               if (existing && !(await files.shareablesOwned(store.data.collectionId)))
                  throw new Error(
                     "A shareables folder already exists that AcroClip didn't make. Rename it or choose another collection before creating shareables."
                  );
               await files.safeDirectory(sharesRoot);
               if (!existing)
                  await writeFile(join(sharesRoot, ".acroclip-owner.json"), JSON.stringify({ collectionId: store.data.collectionId }), { flag: "wx" });
               const folder = join(sharesRoot, dirname(relativePath));
               await files.safeDirectory(folder);
               const final = join(folder, `${basename(original, extname(original))}-${targetMB}MB-${job.id.slice(0, 8)}.mp4`);
               temporary = join(folder, `.acroclip-${job.id}.mp4`);
               release = this.host.claimOutput(temporary);
               await this.encode(
                  part?.source ?? original,
                  temporary,
                  targetMB,
                  job.id,
                  job.signal,
                  (progress, adjusting) => job.update({ progress, message: adjusting ? "Adjusting to fit size limit" : "Creating shareable" }),
                  part
               );
               job.signal.throwIfAborted();
               if ((await fileIdentity(original)) !== store.stored(id).identity) throw new Error(libraryMessages.clipChanged);
               await moveWithoutOverwrite(temporary, final);
               const identity = await fileIdentity(final);
               const size = (await stat(final)).size;
               store.stored(id).shareables.push({
                  id: job.id,
                  relativePath: relative(files.root, final),
                  absolutePath: final,
                  identity,
                  size,
                  targetMB,
                  createdAt: Date.now(),
                  ...(part ? { part: { start: part.start, end: part.end, ...(part.without ? { without: part.without } : {}) } } : {}),
                  ...(automatic ? { automatic: true } : {}),
               });
               await this.host.scan(final);
               job.update({ state: "complete", progress: 1, message: "Shareable ready" });
            } catch (error) {
               job.update({
                  state: job.signal.aborted ? "cancelled" : "failed",
                  message: job.signal.aborted ? "Shareable canceled" : errorMessage(error),
               });
            } finally {
               if (temporary) await rm(temporary, { force: true }).catch(() => undefined);
               release?.();
               this.automatic.delete(job.id);
            }
         },
         jobId
      );
   }

   /** Encodes `original` into `temporary` under the size limit, and checks that nothing got lost. */
   async encode(
      original: string,
      temporary: string,
      targetMB: number,
      name: string,
      signal: AbortSignal,
      onProgress: (progress: number, adjusting: boolean) => void,
      part?: SharePart
   ): Promise<void> {
      const work = join(this.host.files.root, ".acroclip", `shareable-${name}`);
      try {
         await mkdir(work, { recursive: true });
         const whole = await probe(original);
         const from = part && Math.min(part.start, whole.duration);
         const info = part ? { ...whole, duration: Math.min(part.end, whole.duration) - from! } : whole;
         if (info.duration < 0.1) throw new Error("Choose a longer part of the clip to share.");
         // A trim can leave a clip smaller than its shareable's limit, and more bits than the clip has add nothing.
         const limitMB = Math.min(targetMB, ((await stat(original)).size / 1_000_000) * (info.duration / whole.duration));
         await encodeShareable(original, temporary, join(work, "pass"), info, limitMB, {
            signal,
            threads: this.host.threads(),
            onProgress,
            from,
            sound: part?.sound,
         });
         const outputInfo = await probe(temporary);
         if (Math.abs(outputInfo.duration - info.duration) > Math.max(0.25, 2 / info.frameRate))
            throw new Error("The shareable came out incomplete, so it was thrown away. Try again.");
         if (outputInfo.tracks.length !== Math.min(1, part?.sound?.length ?? info.tracks.length))
            throw new Error("The shareable came out without its audio, so it was thrown away. Try again.");
      } finally {
         await rm(work, { recursive: true, force: true }).catch(() => undefined);
      }
   }
}
