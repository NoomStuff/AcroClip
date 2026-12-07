import { afterEach, expect, it, vi } from "vitest";
import { CollectionRefresh, FALLBACK_POLL_MS, UNWATCHED_POLL_MS } from "./collection-refresh";

const refreshers: CollectionRefresh[] = [];
afterEach(() => {
   vi.useRealTimers();
   for (const refresher of refreshers.splice(0)) refresher.close();
});
function refresher(options: Partial<ConstructorParameters<typeof CollectionRefresh>[0]> = {}) {
   const refresh = vi.fn(async () => undefined);
   const value = new CollectionRefresh({ refresh, busy: () => false, log: () => undefined, ...options });
   refreshers.push(value);
   return { value, refresh };
}

it("polls slowly beside a watcher, quickly without one, and waits for exports", async () => {
   vi.useFakeTimers();
   const watched = refresher({ watch: (() => ({ on: () => undefined, close: () => undefined })) as never });
   watched.value.update("/collection", true);
   await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS * 2 + 10);
   expect(watched.refresh).toHaveBeenCalledTimes(3);
   let busy = true;
   const unwatched = refresher({
      busy: () => busy,
      watch: () => {
         throw new Error("ENOSPC");
      },
   });
   unwatched.value.update("/collection", true);
   await vi.advanceTimersByTimeAsync(UNWATCHED_POLL_MS * 2 + 10);
   expect(unwatched.refresh).not.toHaveBeenCalled();
   busy = false;
   await vi.advanceTimersByTimeAsync(UNWATCHED_POLL_MS * 2);
   expect(unwatched.refresh).toHaveBeenCalledTimes(2);
});
