import { afterEach, expect, it, vi } from "vitest";
import { CollectionRefresh, FALLBACK_POLL_MS, UNWATCHED_POLL_MS } from "./collection-refresh";
import type { WatchTree } from "./watch-tree";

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
function fakeWatcher() {
   const state: { open: number; emit: (name: string) => void } = { open: 0, emit: () => undefined };
   const watch = ((root, changed) => {
      state.open++;
      state.emit = (name) => changed(`${root}/${name}`);
      return { close: () => void state.open-- };
   }) satisfies WatchTree;
   return { state, watch };
}

it("refreshes when shown, follows file changes, and ignores AcroClip's own writes", async () => {
   vi.useFakeTimers();
   const { state, watch } = fakeWatcher();
   const { value, refresh } = refresher({ watch });
   value.update("/collection", true);
   await vi.advanceTimersByTimeAsync(0);
   expect(refresh).toHaveBeenCalledTimes(1);
   for (const name of [".acroclip/collection.json", ".acroclip\\thumbnails\\a.jpg", "Nested/.acroclip-export.mp4"]) state.emit(name);
   await vi.advanceTimersByTimeAsync(1000);
   expect(refresh).toHaveBeenCalledTimes(1);
   state.emit("Nested/Moment.mp4");
   state.emit("Nested/Moment 2.mp4");
   await vi.advanceTimersByTimeAsync(1000);
   expect(refresh).toHaveBeenCalledTimes(2);
});

it("does no filesystem work while hidden and catches up when shown again", async () => {
   vi.useFakeTimers();
   const { state, watch } = fakeWatcher();
   const { value, refresh } = refresher({ watch });
   value.update("/collection", true);
   await vi.advanceTimersByTimeAsync(0);
   value.update("/collection", false);
   expect(state.open).toBe(0);
   await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS * 2);
   expect(refresh).toHaveBeenCalledTimes(1);
   value.update("/collection", true);
   await vi.advanceTimersByTimeAsync(0);
   expect(refresh).toHaveBeenCalledTimes(2);
   expect(state.open).toBe(1);
});

it("polls slowly beside a watcher, quickly without one, and waits for exports", async () => {
   vi.useFakeTimers();
   const watched = refresher({ watch: () => ({ close: () => undefined }) });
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

it("watches again once a drive that was gone is back", async () => {
   vi.useFakeTimers();
   const { state, watch } = fakeWatcher();
   const { value, refresh } = refresher({ watch });
   refresh.mockRejectedValueOnce(new Error("ENOENT"));
   value.update("/collection", true);
   const first = state.emit;
   await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS + 1000);
   expect(state.emit).not.toBe(first);
   expect(state.open).toBe(1);
   expect(refresh).toHaveBeenCalledTimes(3);
   await vi.advanceTimersByTimeAsync(1000);
   expect(refresh).toHaveBeenCalledTimes(3);
});
