import { rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join, relative } from "node:path";
import type { Job } from "../shared/types";
import type { JobControl, JobLane, JobSpec } from "./clip-trims";
import type { CollectionFiles } from "./collection-files";
import type { MetadataStore } from "./collection-metadata";
import { fileIdentity, publishWithoutOverwrite } from "./file-ops";
import { encodeShareable, probe } from "./media";
import { libraryMessages } from "./library-messages";
import { errorText } from "./error-message";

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
   /** Shows a shareable that was published at `path`, and stores it. */
   scan(path: string): Promise<unknown>;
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
   create(id: string, relativePath: string, targetMB: number, automatic: boolean): Promise<void> {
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
            const temporaryFiles: string[] = [];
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
               const temporary = join(folder, `.acroclip-${job.id}.mp4`);
               temporaryFiles.push(temporary);
               await this.encode(original, temporary, targetMB, job.id, job.signal, (progress, adjusting) =>
                  job.update({ progress, message: adjusting ? "Adjusting to fit size limit" : "Creating shareable" })
               );
               job.signal.throwIfAborted();
               if ((await fileIdentity(original)) !== store.stored(id).identity) throw new Error(libraryMessages.clipChanged);
               // Hard-link publication is atomic and cannot overwrite a pre-existing file.
               await publishWithoutOverwrite(temporary, final);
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
                  ...(automatic ? { automatic: true } : {}),
               });
               await this.host.scan(final);
               job.update({ state: "complete", progress: 1, message: "Shareable ready" });
            } catch (error) {
               job.update({
                  state: job.signal.aborted ? "cancelled" : "failed",
                  message: job.signal.aborted ? "Shareable canceled" : errorText(error),
               });
            } finally {
               await Promise.all(temporaryFiles.map((path) => rm(path, { force: true }).catch(() => undefined)));
               this.automatic.delete(job.id);
            }
         },
         jobId
      );
   }

   /** Encodes `original` into `temporary` under the size limit, lowering the target up to twice when it comes out too big. */
   async encode(
      original: string,
      temporary: string,
      targetMB: number,
      name: string,
      signal: AbortSignal,
      onProgress: (progress: number, adjusting: boolean) => void
   ): Promise<void> {
      const passLog = join(this.host.files.root, ".acroclip", `pass-${name}`);
      try {
         const info = await probe(original);
         for (let attempt = 0; attempt < 3; attempt++) {
            await encodeShareable(original, temporary, passLog, info, targetMB * Math.pow(0.9, attempt), {
               signal,
               threads: this.host.threads(),
               onProgress: (progress) => onProgress(progress, attempt > 0),
            });
            const size = (await stat(temporary)).size;
            const outputInfo = await probe(temporary);
            if (Math.abs(outputInfo.duration - info.duration) > Math.max(0.25, 2 / info.frameRate))
               throw new Error("The shareable came out incomplete, so it was thrown away. Try again.");
            if (outputInfo.tracks.length !== Math.min(1, info.tracks.length))
               throw new Error("The shareable came out without its audio, so it was thrown away. Try again.");
            if (size <= Math.floor(targetMB * 1_000_000)) return;
         }
         throw new Error("This clip can't get that small. Choose a larger size.");
      } finally {
         await Promise.all([`${passLog}-0.log`, `${passLog}-0.log.mbtree`].map((path) => rm(path, { force: true }).catch(() => undefined)));
      }
   }
}
