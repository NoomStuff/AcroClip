import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip } from "../shared/types";
import { undoSeconds } from "../shared/undo";
import { HeldDeletions } from "./held-deletions";

const clips = ["a", "b", "c"].map((id) => ({ id }) as Clip);
const shown = (held: HeldDeletions) => held.visible(clips).map((clip) => clip.id);
const setup = () => {
   const remove = vi.fn<(ids: readonly string[]) => Promise<void>>(() => Promise.resolve());
   return { remove, held: new HeldDeletions(remove, () => undefined) };
};

describe("held deletions", () => {
   beforeEach(() => void vi.useFakeTimers());
   afterEach(() => void vi.useRealTimers());

   it("brings back the last deletion first and trashes the rest", async () => {
      const { held, remove } = setup();
      held.hold(["a"]);
      held.hold(["b"]);
      expect(shown(held)).toEqual(["c"]);
      expect(held.undo()).toEqual(["b"]);
      expect(shown(held)).toEqual(["b", "c"]);
      await vi.advanceTimersByTimeAsync(undoSeconds * 1000);
      expect(remove).toHaveBeenCalledExactlyOnceWith(["a"]);
      expect(held.undo()).toBeUndefined();
   });

   it("trashes nothing once everything is undone", async () => {
      const { held, remove } = setup();
      held.hold(["a", "b"]);
      held.undo();
      await vi.advanceTimersByTimeAsync(undoSeconds * 2000);
      expect(remove).not.toHaveBeenCalled();
      expect(shown(held)).toEqual(["a", "b", "c"]);
   });

   it("gives each deletion the full time to undo", async () => {
      const { held, remove } = setup();
      held.hold(["a"]);
      await vi.advanceTimersByTimeAsync(undoSeconds * 900);
      held.hold(["b"]);
      await vi.advanceTimersByTimeAsync(undoSeconds * 900);
      expect(remove).not.toHaveBeenCalled();
   });

   it("waits on exit for files that are still moving, and keeps their clips hidden until then", async () => {
      const { held, remove } = setup();
      let moved!: () => void;
      remove.mockImplementationOnce(() => new Promise((resolve) => (moved = resolve)));
      held.hold(["a"]);
      await vi.advanceTimersByTimeAsync(undoSeconds * 1000);
      const flushed = vi.fn();
      void held.flush().then(flushed);
      await vi.advanceTimersByTimeAsync(10);
      expect(flushed).not.toHaveBeenCalled();
      expect(shown(held)).toEqual(["b", "c"]);
      moved();
      await vi.advanceTimersByTimeAsync(10);
      expect(flushed).toHaveBeenCalled();
   });
});
