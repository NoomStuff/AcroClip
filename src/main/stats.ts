import { appendFile, open, readdir, readFile, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { statsFileName, statsVersion } from "../shared/stats";
import { parseStatsLog, statsEventSchema } from "../shared/stats-log";
import type { StatsEvent, StatsEventInput } from "../shared/stats-log";
import { errorText } from "./error-message";
import { missingFile } from "./file-ops";

interface StatsOptions {
   root: () => string;
   directory: (root: string) => Promise<string>;
   enabled: () => boolean;
   onError?: (message: string) => void;
   delayMs?: number;
}

// Long enough to look around the stats page, without keeping years of history in memory while a game runs.
const keepMs = 60_000;
const retryMs = 30_000;
// Events waiting for a folder that can't be written, as when its drive is unplugged. Past this the oldest go.
const maxWaiting = 10_000;

// Stats failures must never fail a save, share or delete, so writes never throw into callers.
export class StatsLog {
   private pending: Array<{ root: string; event: StatsEvent }> = [];
   private timer: NodeJS.Timeout | undefined;
   private writing: Promise<void> = Promise.resolve();
   private failed = false;
   private months = new Map<string, { stamp: string; events: StatsEvent[] }>();
   private forget: NodeJS.Timeout | undefined;
   private readonly options: StatsOptions;
   constructor(options: StatsOptions) {
      this.options = options;
   }

   record(input: StatsEventInput, at = Date.now()): void {
      const root = this.options.root();
      if (!root || !this.options.enabled()) return;
      const parsed = statsEventSchema.safeParse(input);
      if (!parsed.success) {
         this.options.onError?.(`stats: dropped an invalid ${input.type} event`);
         return;
      }
      this.pending.push({ root, event: { ...parsed.data, v: statsVersion, at } });
      this.schedule(this.options.delayMs ?? 2000);
   }

   private schedule(delayMs: number): void {
      this.timer ??= setTimeout(() => void this.flush(), delayMs);
   }

   flush(): Promise<void> {
      clearTimeout(this.timer);
      this.timer = undefined;
      const batch = this.pending;
      this.pending = [];
      this.writing = this.writing.then(() => this.write(batch));
      return this.writing;
   }

   async clear(root: string): Promise<void> {
      this.pending = this.pending.filter((entry) => entry.root !== root);
      const clearing = this.writing.then(() => rm(join(root, ".acroclip", "stats"), { recursive: true, force: true }));
      this.writing = clearing.catch(() => undefined);
      await clearing;
   }

   async read(root: string): Promise<StatsEvent[]> {
      await this.flush();
      const directory = join(root, ".acroclip", "stats");
      const names = await readdir(directory).catch(() => [] as string[]);
      const files = names.filter((name) => /^events-\d{4}-\d{2}\.jsonl$/.test(name)).sort();
      clearTimeout(this.forget);
      this.forget = setTimeout(() => this.months.clear(), keepMs).unref();
      return (await Promise.all(files.map((name) => this.month(join(directory, name))))).flat();
   }

   private async month(path: string): Promise<StatsEvent[]> {
      const info = await stat(path).catch(() => undefined);
      if (!info) return [];
      const stamp = `${info.size}:${info.mtimeMs}`;
      const known = this.months.get(path);
      if (known?.stamp === stamp) return known.events;
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined) return known?.events ?? [];
      const events = parseStatsLog(text);
      this.months.set(path, { stamp, events });
      return events;
   }

   private async write(batch: Array<{ root: string; event: StatsEvent }>): Promise<void> {
      const files = new Map<string, { root: string; name: string; entries: typeof batch }>();
      for (const entry of batch) {
         const name = statsFileName(entry.event.at);
         const key = `${entry.root}\n${name}`;
         const file = files.get(key) ?? { root: entry.root, name, entries: [] };
         file.entries.push(entry);
         files.set(key, file);
      }
      for (const file of files.values()) {
         try {
            const directory = await this.options.directory(file.root);
            await appendLines(
               join(directory, file.name),
               file.entries.map(({ event }) => JSON.stringify(event))
            );
            this.failed = false;
         } catch (error) {
            this.report(`stats: ${errorText(error)}`);
            this.pending = [...file.entries, ...this.pending].slice(-maxWaiting);
            this.schedule(retryMs);
         }
      }
   }

   private report(message: string) {
      if (this.failed) return;
      this.failed = true;
      this.options.onError?.(message);
   }
}

/** Adds whole lines or nothing. A line torn by a power cut is closed first, or it would take the next event with it. */
async function appendLines(path: string, lines: string[]): Promise<void> {
   const { size, torn } = await lineEnd(path);
   try {
      await appendFile(path, `${torn ? "\n" : ""}${lines.join("\n")}\n`, "utf8");
   } catch (error) {
      await truncate(path, size).catch(() => undefined);
      throw error;
   }
}

async function lineEnd(path: string): Promise<{ size: number; torn: boolean }> {
   const handle = await open(path, "r").catch((error: unknown) => {
      if (missingFile(error)) return undefined;
      throw error;
   });
   if (!handle) return { size: 0, torn: false };
   try {
      const { size } = await handle.stat();
      const last = size ? (await handle.read(Buffer.alloc(1), 0, 1, size - 1)).buffer : undefined;
      return { size, torn: !!last && last[0] !== 10 };
   } finally {
      await handle.close();
   }
}
