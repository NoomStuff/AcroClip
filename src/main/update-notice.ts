import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { UpdateState } from "../shared/types";

const LOOK_EVERY_MS = 10_000;
const REPEAT_AFTER_MS = 24 * 60 * 60_000;
const shownSchema = z.object({ version: z.string(), at: z.number() });

interface UpdateNoticeOptions {
   path: string;
   update: () => UpdateState;
   /** Whether a banner interrupts nothing right now. */
   calm: () => Promise<boolean>;
   show: (message: string, detail: string) => void;
}

/** Tells the person about an update once, when nothing else needs their attention. */
export class UpdateNotice {
   private shown: z.infer<typeof shownSchema> | undefined;
   private timer: ReturnType<typeof setInterval> | null = null;
   private started = false;
   private calmBefore = false;
   private looking = false;
   private readonly options: UpdateNoticeOptions;

   constructor(options: UpdateNoticeOptions) {
      this.options = options;
   }

   async start(): Promise<void> {
      this.shown = await readFile(this.options.path, "utf8")
         .then((text) => shownSchema.safeParse(JSON.parse(text)).data)
         .catch(() => undefined);
      this.started = true;
      this.changed();
   }

   changed(): void {
      if (!this.started) return;
      if (!this.waiting) this.stop();
      else if (!this.timer) {
         this.timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
         this.timer.unref();
      }
   }

   private get waiting(): boolean {
      const { state, mode, version } = this.options.update();
      return version !== this.shown?.version && (state === "ready" || (state === "available" && mode !== "automatic"));
   }

   private stop(): void {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.calmBefore = false;
   }

   private async look(): Promise<void> {
      if (this.looking) return;
      const now = Date.now();
      if (this.shown && now >= this.shown.at && now - this.shown.at < REPEAT_AFTER_MS) return;
      this.looking = true;
      try {
         const calm = await this.options.calm().catch(() => false);
         // Two calm looks in a row, so it doesn't land between two matches or right after switching windows.
         const settled = calm && this.calmBefore;
         this.calmBefore = calm;
         if (!settled || !this.waiting) return;
         const { state, version } = this.options.update();
         this.shown = { version, at: now };
         this.stop();
         if (state === "ready") this.options.show("Update ready", `Click to open AcroClip, then restart into ${version}.`);
         else this.options.show("Update available", `Click to open AcroClip and get ${version}.`);
         await writeFile(this.options.path, JSON.stringify(this.shown)).catch(() => undefined);
      } finally {
         this.looking = false;
      }
   }
}
