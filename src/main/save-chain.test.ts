import { describe, expect, it } from "vitest";
import { SaveChain } from "./save-chain";
import type { ChainSettled } from "./save-chain";

type Merge = { merged: boolean; sharesCancelled: boolean };
const merged = (result: ChainSettled<Merge>) => !(result.outcome instanceof Error) && result.outcome.merged;

const footage = (clipId: string, start: number, end: number) => ({ clipId, start, end, session: "s" });
function deferred() {
   let resolve!: (merged: boolean) => void;
   const promise = new Promise<boolean>((done) => (resolve = done));
   return { promise, resolve };
}

describe("saves that extend the previous clip", () => {
   it("counts a chain from its first clip while merges run, and from the clip that kept apart when one fails", async () => {
      const outcomes = new Map<string, ReturnType<typeof deferred>>();
      const chain = new SaveChain(async (_older, newer) => ({ merged: await outcomes.get(newer)!.promise, sharesCancelled: false }));
      const settled: Array<[string, ChainSettled<Merge>]> = [];
      for (const id of ["b", "c"]) outcomes.set(id, deferred());
      chain.saved(footage("a", 0, 60));
      chain.extend(footage("b", 30, 90), (result) => settled.push(["b", result]));
      chain.extend(footage("c", 70, 130), (result) => settled.push(["c", result]));
      expect(chain.previous).toEqual(footage("c", 0, 130));
      expect(chain.busy).toBe(true);
      outcomes.get("b")!.resolve(false);
      await new Promise((resolve) => setTimeout(resolve));
      // b kept its own footage, so c can only reach back to b's start.
      expect(chain.previous).toEqual(footage("c", 30, 130));
      outcomes.get("c")!.resolve(true);
      await chain.idle();
      expect(chain.busy).toBe(false);
      expect(settled.map(([id, result]) => [id, merged(result), result.share])).toEqual([
         ["b", false, []],
         ["c", true, ["c"]],
      ]);
   });

   it("shares a clip only once nothing queued will extend it, and gives a kept clip its share back", async () => {
      const chain = new SaveChain(async (older) => ({ merged: older !== "b", sharesCancelled: older !== "b" }));
      const shares: string[][] = [];
      chain.saved(footage("a", 0, 60));
      chain.extend(footage("b", 30, 90), (result) => shares.push(result.share));
      chain.extend(footage("c", 70, 130), (result) => shares.push(result.share));
      await chain.idle();
      expect(shares).toEqual([[], ["b", "c"]]);
   });

   it("reports a merge that throws as kept apart and keeps going", async () => {
      const chain = new SaveChain(async (_older, newer) => {
         if (newer === "b") throw new Error("Wait for the collection to finish opening.");
         return { merged: true, sharesCancelled: false };
      });
      const results: ChainSettled<Merge>[] = [];
      chain.saved(footage("a", 0, 60));
      chain.extend(footage("b", 30, 90), (result) => {
         results.push(result);
         throw new Error("A broken report");
      });
      chain.extend(footage("c", 70, 130), (result) => results.push(result));
      await chain.idle();
      expect(results.map((result) => (result.outcome instanceof Error ? result.outcome.message : result.outcome.merged))).toEqual([
         "Wait for the collection to finish opening.",
         true,
      ]);
      expect(chain.previous).toEqual(footage("c", 30, 130));
   });
});
