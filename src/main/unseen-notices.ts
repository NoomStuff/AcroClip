import type { AppEvent } from "../shared/types";

type Notice = Extract<AppEvent, { type: "notice" }>;

const maximum = 20;

/** Holds problems reported while the window was hidden or still loading, so they show once it's there. */
export class UnseenNotices {
   private readonly held = new Map<string, Notice>();
   private pageReady = false;
   private opening: (() => void) | undefined;
   private readonly shown: () => boolean;
   private readonly deliver: (event: AppEvent) => void;

   constructor(shown: () => boolean, deliver: (event: AppEvent) => void) {
      this.shown = shown;
      this.deliver = deliver;
   }

   /** The page listens from its first state request until it's released. */
   setPageReady(ready: boolean): void {
      this.pageReady = ready;
      if (ready) {
         this.opening?.();
         this.opening = undefined;
      }
      this.show();
   }

   /** Runs once the page listens, right away when it already does. Only the latest request counts. */
   whenPageReady(action: () => void): void {
      if (this.pageReady) action();
      else this.opening = action;
   }

   send(event: AppEvent): void {
      if (event.type === "notice-clear") this.held.delete(event.key);
      if (event.type !== "notice" || this.watching) return this.deliver(event);
      const key = event.key ?? event.message;
      this.held.delete(key);
      if (event.error || event.tone === "warning") this.held.set(key, event);
      for (const oldest of this.held.keys()) {
         if (this.held.size <= maximum) break;
         this.held.delete(oldest);
      }
   }

   /** Shows what was held as pills, since the moment itself has passed. */
   show(): void {
      if (!this.watching) return;
      const notices = [...this.held.values()];
      this.held.clear();
      for (const notice of notices) this.deliver({ ...notice, keep: true, toast: false });
   }

   private get watching(): boolean {
      return this.pageReady && this.shown();
   }
}
