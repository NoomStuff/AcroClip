import { readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";

// Each save writes the whole file, and filling a new library adds clips for minutes.
const saveDelayMs = 15_000;

export class LoudnessCache {
   private readonly entries = new Map<string, string>();
   private loaded: Promise<void> | undefined;
   private saveTimer: ReturnType<typeof setTimeout> | undefined;
   readonly file: string;
   private readonly limit: number;
   constructor(file: string, limit = 50_000) {
      this.file = file;
      this.limit = limit;
   }

   static key(path: string, size: number, modified: number): string {
      return `${path}\0${size}\0${Math.round(modified)}`;
   }

   async get(key: string): Promise<number[] | undefined> {
      await this.load();
      const stored = this.entries.get(key);
      if (stored === undefined) return undefined;
      this.entries.delete(key);
      this.entries.set(key, stored);
      return decodeLevels(stored);
   }

   async has(key: string): Promise<boolean> {
      await this.load();
      return this.entries.has(key);
   }

   async set(key: string, levels: readonly number[]): Promise<void> {
      await this.load();
      this.entries.delete(key);
      this.entries.set(key, encodeLevels(levels));
      for (const oldest of this.entries.keys()) {
         if (this.entries.size <= this.limit) break;
         this.entries.delete(oldest);
      }
      this.scheduleSave();
   }

   async retain(keys: ReadonlySet<string>): Promise<void> {
      await this.load();
      let removed = false;
      for (const key of [...this.entries.keys()])
         if (!keys.has(key)) {
            this.entries.delete(key);
            removed = true;
         }
      if (removed) this.scheduleSave();
   }

   discard(): void {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
   }

   async flush(): Promise<void> {
      if (this.saveTimer === undefined) return;
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      await this.save();
   }

   private load(): Promise<void> {
      this.loaded ??= readFile(this.file, "utf8").then(
         (text) => {
            const parsed = cacheSchema.safeParse(JSON.parse(text));
            if (parsed.success) for (const [key, levels] of parsed.data.entries) this.entries.set(key, levels);
         },
         () => undefined
      );
      return this.loaded.catch(() => undefined);
   }

   private scheduleSave(): void {
      if (this.saveTimer !== undefined) return;
      this.saveTimer = setTimeout(() => {
         this.saveTimer = undefined;
         void this.save();
      }, saveDelayMs);
      this.saveTimer.unref?.();
   }

   private async save(): Promise<void> {
      const temporary = `${this.file}.${process.pid}.tmp`;
      try {
         await writeFile(temporary, JSON.stringify({ version: 1, entries: [...this.entries] }));
         await rename(temporary, this.file);
      } catch {
         // A failed write is retried by the next save.
      }
   }
}

const cacheSchema = z.object({ version: z.literal(1), entries: z.array(z.tuple([z.string().max(8192), z.string().max(4096)])).max(100_000) });

function encodeLevels(levels: readonly number[]): string {
   return Buffer.from(levels.map((level) => Math.round(Math.min(1, Math.max(0, level)) * 255))).toString("base64");
}

function decodeLevels(encoded: string): number[] {
   return Array.from(Buffer.from(encoded, "base64"), (byte) => byte / 255);
}
