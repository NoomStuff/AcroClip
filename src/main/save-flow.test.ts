import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import type { Clip, OverlapClips } from "../shared/types";
import { stoppedRecorder } from "../shared/defaults";
import { SaveFlow } from "./save-flow";

let root: string;
beforeEach(async () => {
   root = await mkdtemp(join(tmpdir(), "acroclip-save-flow-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const small = { width: 640, height: 360 },
   large = { width: 1920, height: 1080 };

function flow(overlapClips: OverlapClips) {
   const pending: string[] = [];
   const clips = new Map<string, Clip>();
   const notice = vi.fn();
   const record = vi.fn();
   const countClip = vi.fn();
   const mergeRecordings = vi.fn(() => Promise.resolve({ merged: true as const, duration: 70, size: 1, previousKept: false }));
   let landing: Pick<Clip, "width" | "height" | "duration">;
   const saves = new SaveFlow({
      session: { saveCheck: () => ({ kind: "save" }), closing: false } as never,
      recorder: {
         status: { ...stoppedRecorder, state: "recording", startedAt: 1, availableSeconds: 60, bufferedSourceId: "window:1", bufferedSourceName: "Game" },
         pendingSavePaths: pending,
         save: (path: string) => Promise.resolve(void pending.push(path)),
      } as never,
      collections: {
         root,
         clip: (id: string) => clips.get(id),
         finishFileChanges: () => Promise.resolve(),
         applicationFolder: () => "Game",
         registerRecording: (path: string) => {
            const clip = { id: path, path, thumbnail: "", tracks: [], size: 1, source: "Game", ...landing } as unknown as Clip;
            clips.set(path, clip);
            return Promise.resolve(clip);
         },
         untouched: () => true,
         cancelAutomaticShareables: () => Promise.resolve(false),
         mergeRecordings,
         createShareable: () => Promise.reject(new Error("unused")),
      } as never,
      sources: () => [],
      preferences: () => ({ ...defaultPreferences, collection: root, clipSeconds: 60, overlapClips, autoShare: false }),
      presence: { gameInFront: () => undefined, savedApplication: () => Promise.resolve(undefined), countClip } as never,
      usage: { nextSessionClip: () => undefined, footageScreen: () => undefined },
      checkStorage: () => undefined,
      stats: { record },
      notices: { notice, send: vi.fn() },
      attended: () => false,
      thumbnail: () => "",
      trash: () => Promise.resolve(),
      changed: () => undefined,
      log: () => undefined,
   });
   const land = (path: string, size: typeof small, duration: number, endedBefore = 0, earlierPartOf?: string) => {
      landing = { ...size, duration };
      return saves.landed(path, "Game", {
         previousFootage: false,
         secondsSinceCapture: endedBefore,
         gapSeconds: 0,
         ...(earlierPartOf ? { earlierPartOf } : {}),
      });
   };
   const press = async () => {
      await saves.save("shortcut");
      return pending.at(-1)!;
   };
   const messages = () => notice.mock.calls.filter(([, , kind]) => kind === "saved").map(([message]: unknown[]) => message);
   return { saves, press, land, messages, record, countClip, mergeRecordings };
}

describe("a save split by a size change", () => {
   it("counts and reports one press, after both clips landed", async () => {
      const { saves, press, land, messages, record, countClip, mergeRecordings } = flow("merge");
      const path = await press();
      await land(`${path} (640x360)`, small, 40, 20, path);
      expect(messages()).toEqual([]);
      expect(saves.saving).toHaveLength(1);
      await land(path, large, 19);
      expect(messages()).toEqual(["Saved as 2 clips"]);
      expect(saves.saving).toHaveLength(0);
      expect(record).toHaveBeenCalledTimes(1);
      expect(countClip).toHaveBeenCalledTimes(1);
      expect(mergeRecordings).not.toHaveBeenCalled();
   });
   it("extends the clip saved before the switch with the earlier part only", async () => {
      const { saves, press, land, messages, mergeRecordings } = flow("merge");
      const first = await press();
      await land(first, small, 60);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 20_000);
      const second = await press();
      vi.restoreAllMocks();
      const earlier = `${second} (640x360)`;
      await land(earlier, small, 48, 12, second);
      await land(second, large, 11.7);
      await saves.mergesSettled();
      expect(mergeRecordings.mock.calls).toEqual([[first, earlier, expect.anything()]]);
      expect(messages()).toEqual(["Clip saved", "Clip saved"]);
   });
});
