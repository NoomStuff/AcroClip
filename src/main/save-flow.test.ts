import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import type { Clip, OverlapClips } from "../shared/types";
import { stoppedRecorder } from "../shared/defaults";
import type { MergeOutcome } from "./collection";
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
   const mergeRecordings = vi.fn<(older: string, newer: string, trash: unknown, signal: AbortSignal) => Promise<MergeOutcome>>(() =>
      Promise.resolve({ merged: true, duration: 70, size: 1, previousKept: false })
   );
   let landing: Pick<Clip, "width" | "height" | "duration">;
   const seen: Array<{ clips: string[]; extended: Array<string | undefined>; merges: Record<string, string> }> = [];
   const saves: SaveFlow = new SaveFlow({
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
      recordingSession: () => 1,
      checkStorage: () => undefined,
      stats: { record },
      notices: { notice, send: vi.fn() },
      attended: () => false,
      thumbnail: () => "",
      trash: () => Promise.resolve(),
      changed: () => seen.push({ clips: [...clips.keys()], extended: saves.saving.map((saving) => saving.extends), merges: Object.fromEntries(saves.merges) }),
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
   const messages = () => notice.mock.calls.filter(([, , kind]) => kind !== "saving").map(([message]: unknown[]) => message);
   return { saves, press, land, messages, record, countClip, mergeRecordings, seen };
}

describe("a save that extends the clip before it", () => {
   it("says so from the press until the merge is done", async () => {
      const { saves, press, land, seen } = flow("merge");
      const first = await press();
      expect(seen[0]!.extended).toEqual([undefined]);
      await land(first, large, 60);
      seen.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await press();
      expect(seen.every(({ extended }) => extended[0] === first)).toBe(true);
      seen.length = 0;
      await land(second, large, 60);
      expect(seen[0]).toEqual({ clips: [first, second], extended: [], merges: { [first]: second } });
      await saves.mergesSettled();
      expect(seen.at(-1)!.merges).toEqual({});
   });
   it("follows a save that isn't done yet", async () => {
      const { saves, press } = flow("merge");
      await press();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await press();
      expect(saves.saving.map((saving) => saving.extends)).toEqual([undefined, saves.saving[0]!.id]);
   });
   it("expects a clip of its own when extending is off", async () => {
      const { saves, press, land } = flow("keep");
      await land(await press(), large, 60);
      await press();
      expect(saves.saving[0]!.extends).toBeUndefined();
   });
});

describe("a save split by a size change", () => {
   it("becomes one clip, reported and counted once", async () => {
      const { saves, press, land, messages, record, countClip, mergeRecordings } = flow("merge");
      const path = await press();
      await land(`${path} (640x360)`, small, 40, 20, path);
      expect(messages()).toEqual([]);
      expect(saves.saving).toHaveLength(1);
      await land(path, large, 19);
      expect(messages()).toEqual(["Clip saved"]);
      expect(saves.saving).toHaveLength(0);
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]![0]).toMatchObject({ outcome: "saved", seconds: 60 });
      expect(countClip).toHaveBeenCalledTimes(1);
      await saves.mergesSettled();
      expect(mergeRecordings.mock.calls.map(([older, newer]) => [older, newer])).toEqual([[`${path} (640x360)`, path]]);
      expect(messages()).toEqual(["Clip saved"]);
   });
   it("joins every part when the window grew more than once, even with extending off", async () => {
      const { saves, press, land, record, mergeRecordings } = flow("keep");
      const path = await press();
      await land(`${path} (640x360)`, small, 20, 40, path);
      await land(`${path} (1280x720)`, { width: 1280, height: 720 }, 20, 19, path);
      await land(path, large, 18);
      await vi.waitFor(() => expect(saves.merging).toBe(false));
      expect(mergeRecordings.mock.calls.map(([older, newer]) => [older, newer])).toEqual([
         [`${path} (640x360)`, `${path} (1280x720)`],
         [`${path} (1280x720)`, path],
      ]);
      expect(record).toHaveBeenCalledTimes(1);
   });
   it("never extends a joined clip with a later save", async () => {
      const { saves, press, land, mergeRecordings } = flow("merge");
      const path = await press();
      await land(`${path} (640x360)`, small, 40, 20, path);
      await land(path, large, 19);
      const next = await press();
      await land(next, large, 19);
      await vi.waitFor(() => expect(saves.merging).toBe(false));
      expect(mergeRecordings).toHaveBeenCalledTimes(1);
   });
   it("says so when the parts couldn't be joined", async () => {
      const { saves, press, land, messages, mergeRecordings } = flow("keep");
      mergeRecordings.mockResolvedValue({ merged: false, reason: "Not enough free storage to merge." });
      const path = await press();
      await land(`${path} (640x360)`, small, 40, 20, path);
      await land(path, large, 19);
      await vi.waitFor(() => expect(saves.merging).toBe(false));
      expect(messages()).toEqual(["Clip saved", "Saved as separate clips"]);
   });
   it("stops joining when AcroClip exits", async () => {
      const { saves, press, land, mergeRecordings } = flow("keep");
      mergeRecordings.mockImplementation(
         (_older, _newer, _trash, signal) =>
            new Promise((resolve) => signal.addEventListener("abort", () => resolve({ merged: false, reason: "Cancelled" }), { once: true }))
      );
      const path = await press();
      await land(`${path} (640x360)`, small, 40, 20, path);
      await land(path, large, 19);
      await vi.waitFor(() => expect(mergeRecordings).toHaveBeenCalled());
      await saves.mergesSettled();
      expect(saves.merging).toBe(false);
   });
   it("extends the clip saved before the switch with the earlier part, and keeps the rest as the new clip", async () => {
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
      expect(mergeRecordings.mock.calls.map(([older, newer]) => [older, newer])).toEqual([[first, earlier]]);
      expect(messages()).toEqual(["Clip saved", "Clip saved"]);
   });
});
