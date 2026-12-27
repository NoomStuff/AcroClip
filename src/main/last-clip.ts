import { sendableFile, type Sendable } from "../shared/sendable";
import { bindingFor, formatBinding } from "../shared/shortcuts";
import type { Clip, Job, Preferences } from "../shared/types";
import { bannerArtwork, type AppNotices } from "./app-notices";

interface LastClipOptions {
   clips: () => readonly Clip[];
   jobs: () => readonly Job[];
   saving: () => boolean;
   preferences: () => Preferences;
   create: (clipId: string, targetMB: number) => Promise<void>;
   copy: (path: string) => Promise<void>;
   thumbnail: (url: string) => string;
   notices: Pick<AppNotices, "notice">;
}

const megabytes = (size: number) => `${(size / 1_000_000).toFixed(1)} MB`;

/** Copies the newest clip from inside a game. A press only ever copies what's ready now, so nothing lands on the clipboard later. */
export class LastClip {
   private readonly options: LastClipOptions;
   constructor(options: LastClipOptions) {
      this.options = options;
   }

   async copy(): Promise<void> {
      const { saving, preferences, jobs, create, copy } = this.options;
      const limit = preferences().shareSizeMB;
      if (saving()) return this.say("The clip is still saving", "Press again in a moment.");
      const clip = this.newest();
      if (!clip) return this.say("No clips to copy yet");
      const file = sendableFile(clip, limit);
      if (file) {
         await copy(file.path);
         return this.say("Copied, ready to paste", `${clip.name} · ${megabytes(file.size)}`, clip, true);
      }
      const job = jobs().find((item) => item.clipId === clip.id && item.kind === "shareable" && ["queued", "running"].includes(item.state));
      if (job) return this.say(`Shareable is at ${Math.round(job.progress * 100)}%`, this.promise(), clip);
      this.say(`Making a ${limit} MB shareable`, this.promise(), clip);
      await create(clip.id, limit);
      const made = this.ready(clip.id, limit);
      if (made) this.say("Shareable ready", `${this.again()} to copy it · ${megabytes(made.size)}`, clip, true);
   }

   private newest(): Clip | undefined {
      return this.options.clips().reduce<Clip | undefined>((latest, clip) => (!latest || clip.createdAt > latest.createdAt ? clip : latest), undefined);
   }
   private ready(id: string, limit: number): Sendable | undefined {
      const clip = this.options.clips().find((item) => item.id === id);
      return clip && sendableFile(clip, limit);
   }
   private promise(): string {
      return this.options.preferences().notificationSaveSound ? "You'll hear when it's ready." : "You'll see it here when it's ready.";
   }
   private again(): string {
      const key = bindingFor(this.options.preferences(), "copyLastClip");
      return key ? `Press ${formatBinding(key, process.platform === "darwin")}` : "Choose Copy last clip again";
   }
   private say(message: string, detail = "", clip?: Clip, done = false): void {
      this.options.notices.notice(
         message,
         false,
         done ? "saved" : "save-note",
         "native",
         { ...(detail ? { detail } : {}) },
         clip ? { open: { clip: clip.id, path: clip.path }, ...bannerArtwork(this.options.thumbnail(clip.thumbnail), undefined) } : {}
      );
   }
}
