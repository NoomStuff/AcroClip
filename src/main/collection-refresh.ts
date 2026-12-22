import { errorText } from "./error-message";
import { type WatchTree, watchTree } from "./watch-tree";

const SETTLE_MS = 250;
// Network and removable volumes can drop file events, so a slow poll still runs while the library is in view.
export const FALLBACK_POLL_MS = 30_000;
export const UNWATCHED_POLL_MS = 5000;
/** More changes than this are cheaper to find by looking at everything. */
const MAX_CHANGES = 1000;

interface RefreshOptions {
   /** Looks at `paths`, or at everything without them. */
   refresh: (paths?: string[]) => Promise<unknown>;
   busy: () => boolean;
   log: (message: string) => void;
   watch?: WatchTree;
}

const ownedPath = (name: string) => /(^|[\\/])\.acroclip([\\/]|$)/.test(name) || /(^|[\\/])\.acroclip-[^\\/]*$/.test(name);

// Hidden windows do no filesystem work, so capture and games keep the disk to themselves.
export class CollectionRefresh {
   private readonly options: RefreshOptions;
   private root = "";
   private active = false;
   private watcher: ReturnType<WatchTree> | null = null;
   private settle: ReturnType<typeof setTimeout> | null = null;
   private poll: ReturnType<typeof setInterval> | null = null;
   private running = false;
   private again = false;
   private changed: Set<string> | "all" = "all";
   private failure = "";
   constructor(options: RefreshOptions) {
      this.options = options;
   }
   update(root: string, active: boolean): void {
      const changedRoot = root !== this.root;
      if (!changedRoot && active === this.active) return;
      const resumed = active && (!this.active || changedRoot);
      this.stop();
      this.root = root;
      this.active = active && !!root;
      if (!this.active) return;
      this.watch();
      if (resumed) this.request(0);
   }
   close(): void {
      this.stop();
      this.active = false;
   }
   private watch(): void {
      this.watcher?.close();
      this.watcher = this.startWatcher(this.root);
      this.startPoll();
   }
   private startPoll(): void {
      if (this.poll) clearInterval(this.poll);
      this.poll = setInterval(() => this.request(0), this.watcher ? FALLBACK_POLL_MS : UNWATCHED_POLL_MS);
      this.poll.unref();
   }
   private startWatcher(root: string): ReturnType<WatchTree> | null {
      try {
         const watcher = (this.options.watch ?? watchTree)(
            root,
            (path) => {
               if (path === null) this.request(SETTLE_MS);
               else if (!ownedPath(path.slice(root.length))) this.request(SETTLE_MS, path);
            },
            (error) => {
               this.options.log(`Collection watcher stopped, polling instead: ${error.message}`);
               if (this.watcher !== watcher) return;
               watcher.close();
               this.watcher = null;
               this.startPoll();
            }
         );
         return watcher;
      } catch (error) {
         this.options.log(`Collection watcher unavailable, polling instead: ${errorText(error)}`);
         return null;
      }
   }
   private stop(): void {
      this.watcher?.close();
      this.watcher = null;
      if (this.settle) clearTimeout(this.settle);
      this.settle = null;
      if (this.poll) clearInterval(this.poll);
      this.poll = null;
   }
   private request(delay: number, path?: string): void {
      if (!this.active) return;
      if (path === undefined || (this.changed !== "all" && this.changed.size >= MAX_CHANGES)) this.changed = "all";
      else if (this.changed !== "all") this.changed.add(path);
      if (this.running) {
         this.again = true;
         return;
      }
      this.schedule(delay);
   }
   private schedule(delay: number): void {
      if (this.settle) clearTimeout(this.settle);
      this.settle = setTimeout(() => void this.run(), delay);
      this.settle.unref();
   }
   private async run(): Promise<void> {
      this.settle = null;
      if (!this.active || this.options.busy()) return;
      this.running = true;
      const changed = this.changed;
      this.changed = new Set();
      try {
         await this.options.refresh(changed === "all" ? undefined : [...changed]);
         // A drive that was gone comes back without the watches it had.
         if (this.failure && this.active) {
            this.watch();
            this.again = true;
            this.changed = "all";
         }
         this.failure = "";
      } catch (error) {
         const text = errorText(error);
         if (text !== this.failure) this.options.log(text);
         this.failure = text;
         this.changed = "all";
      } finally {
         this.running = false;
         if (this.again && this.active) this.schedule(SETTLE_MS);
         this.again = false;
      }
   }
}
