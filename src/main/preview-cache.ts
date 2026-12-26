import { readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";

// Each save writes the whole file, and filling a new library adds clips for minutes.
const saveDelayMs = 15_000;

interface Codec<T> {
   encode(value: T): string;
   decode(stored: string): T;
}

/** What was measured from each clip, in one file that can be rebuilt from the clips. */
export class PreviewCache<T> {
   private readonly entries = new Map<string, string>();
   private loaded: Promise<void> | undefined;
   private saveTimer: ReturnType<typeof setTimeout> | undefined;
   readonly file: string;
   private readonly codec: Codec<T>;
   private readonly limit: number;
   constructor(file: string, codec: Codec<T>, limit = 50_000) {
      this.file = file;
      this.codec = codec;
      this.limit = limit;
   }

   async get(key: string): Promise<T | undefined> {
      await this.load();
      const stored = this.entries.get(key);
      if (stored === undefined) return undefined;
      this.entries.delete(key);
      this.entries.set(key, stored);
      return this.codec.decode(stored);
   }

   async has(key: string): Promise<boolean> {
      await this.load();
      return this.entries.has(key);
   }

   async set(key: string, value: T): Promise<void> {
      await this.load();
      this.entries.delete(key);
      this.entries.set(key, this.codec.encode(value));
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

const levels: Codec<readonly number[]> = {
   encode: (value) => Buffer.from(value.map((level) => Math.round(Math.min(1, Math.max(0, level)) * 255))).toString("base64"),
   decode: (stored) => Array.from(Buffer.from(stored, "base64"), (byte) => byte / 255),
};

const seconds: Codec<readonly number[]> = {
   encode: (value) => value.map((time) => time.toFixed(1)).join(" "),
   decode: (stored) => (stored ? stored.split(" ").map(Number).filter(Number.isFinite) : []),
};

export class LoudnessCache extends PreviewCache<readonly number[]> {
   constructor(file: string, limit?: number) {
      super(file, levels, limit);
   }
   static key(path: string, size: number, modified: number): string {
      return `${path}\0${size}\0${Math.round(modified)}`;
   }
}

/** When each kill happens, in seconds. An empty list means the clip was searched and shows none. */
export class KillCache extends PreviewCache<readonly number[]> {
   constructor(file: string, limit?: number) {
      super(file, seconds, limit);
   }
}
