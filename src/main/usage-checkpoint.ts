import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { statsEventSchema } from "../shared/stats-log";
import { errorText } from "./error-message";
import type { StatsLog } from "./stats";
import type { UsageTracking } from "./usage-tracking";

const checkpointSchema = z.object({ root: z.string().min(1), at: z.number().int().min(0), events: z.array(statsEventSchema).min(1) });

interface UsageCheckpointOptions {
   path: string;
   root: () => string;
   stats: Pick<StatsLog, "record" | "flush">;
   usage: Pick<UsageTracking, "ongoing">;
   log: (message: string) => void;
   everyMs?: number;
}

/**
 * The stats log gets a capture session or window visit once it ends, which never happens when Windows shuts down or AcroClip
 * is killed. This keeps a copy of the running ones outside the log, and the next launch records what a cut off run left.
 */
export class UsageCheckpoint {
   private working: Promise<void> = Promise.resolve();
   // Until the previous run's copy is recorded, writing this run's would replace it.
   private recovered = false;
   private stored = true;
   private readonly options: UsageCheckpointOptions;

   constructor(options: UsageCheckpointOptions) {
      this.options = options;
   }

   async start(): Promise<void> {
      const { path, root, stats, log, everyMs = 60_000 } = this.options;
      const left = await readFile(path, "utf8")
         .then((text) => checkpointSchema.safeParse(JSON.parse(text)).data)
         .catch(() => undefined);
      if (left?.root === root()) {
         for (const event of left.events) stats.record(event, left.at);
         log(`stats: recorded ${left.events.map((event) => event.type).join(" and ")} time from a run that was cut off`);
         await stats.flush();
      }
      this.recovered = true;
      await this.settle();
      setInterval(() => void this.settle(), everyMs).unref();
   }

   /** Writes ended sessions to the log first, so a session is never missing from both. */
   settle(): Promise<void> {
      this.working = this.working
         .then(() => this.options.stats.flush())
         .then(() => this.write())
         .catch((error: unknown) => this.options.log(`stats: ${errorText(error)}`));
      return this.working;
   }

   private async write(): Promise<void> {
      if (!this.recovered) return;
      const { path, usage } = this.options;
      const root = this.options.root();
      const events = root ? usage.ongoing() : [];
      if (events.length) {
         this.stored = true;
         await writeFile(`${path}.tmp`, JSON.stringify({ root, at: Date.now(), events }));
         await rename(`${path}.tmp`, path);
      } else if (this.stored) {
         await rm(path, { force: true });
         this.stored = false;
      }
   }
}
