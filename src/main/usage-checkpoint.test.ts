import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StatsEventInput } from "../shared/stats-log";
import { UsageCheckpoint } from "./usage-checkpoint";

let folder: string;
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), "acroclip-checkpoint-"))));
afterEach(() => rm(folder, { recursive: true, force: true }));

const session: StatsEventInput = { type: "capture", startedAt: 1000, seconds: 3600, played: [{ source: "Desktop", seconds: 3600 }] };

/** One launch of the app. Dropping it without ending the session is a kill or a shutdown. */
function launch(root = "clips") {
   const running: StatsEventInput[] = [];
   const record = vi.fn<(event: StatsEventInput, at?: number) => void>();
   const checkpoint = new UsageCheckpoint({
      path: join(folder, "usage.json"),
      root: () => root,
      stats: { record, flush: async () => undefined },
      usage: { ongoing: () => running },
      log: () => undefined,
   });
   return { checkpoint, running, record };
}

it("records a session cut off by a shutdown once, at the time it was last seen", async () => {
   const first = launch();
   await first.checkpoint.start();
   first.running.push(session);
   await first.checkpoint.settle();
   const { at } = JSON.parse(await readFile(join(folder, "usage.json"), "utf8")) as { at: number };

   const second = launch();
   // This run's window can open before the collection is ready, and must not replace what the last run left.
   second.running.push({ type: "window", seconds: 1 });
   await second.checkpoint.settle();
   second.running.pop();
   await second.checkpoint.start();
   expect(second.record).toHaveBeenCalledExactlyOnceWith(session, at);

   const third = launch();
   await third.checkpoint.start();
   expect(third.record).not.toHaveBeenCalled();
});

it("leaves nothing behind once the session ended", async () => {
   const { checkpoint, running } = launch();
   await checkpoint.start();
   running.push(session);
   await checkpoint.settle();
   running.pop();
   await checkpoint.settle();
   expect(existsSync(join(folder, "usage.json"))).toBe(false);
});

it("doesn't record a session into another collection", async () => {
   const first = launch();
   await first.checkpoint.start();
   first.running.push(session);
   await first.checkpoint.settle();
   const second = launch("elsewhere");
   await second.checkpoint.start();
   expect(second.record).not.toHaveBeenCalled();
});
