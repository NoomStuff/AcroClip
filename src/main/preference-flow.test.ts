import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultPreferences, stoppedRecorder } from "../shared/defaults";
import type { AppState, RecorderState } from "../shared/types";
import { CaptureSession } from "./capture-session";
import { PreferenceFlow } from "./preference-flow";

vi.mock("electron", () => ({ systemPreferences: { getMediaAccessStatus: () => "granted" } }));

let folder: string;
beforeEach(async () => {
   folder = await mkdtemp(join(tmpdir(), "acroclip-preference-flow-"));
});
afterEach(() => rm(folder, { recursive: true, force: true }));

/** The real session and preference flow, joined the way the app joins them, around a recorder that starts at once. */
async function harness() {
   let status: RecorderState = { ...stoppedRecorder, supported: true };
   const starts: string[] = [];
   const session: CaptureSession = new CaptureSession({
      status: () => status,
      notices: { startFailed: vi.fn(), stoppingRequested: vi.fn(), stopFailed: vi.fn(), restartKind: undefined, startingDetail: undefined },
      refusal: () => (flow.value.setupComplete ? undefined : "Finish setup before capturing."),
      announce: () => undefined,
      launch: async () => {
         await flow.settled();
         starts.push(flow.value.shortcut);
         status = { ...status, state: "recording" };
      },
      halt: async () => {
         status = { ...status, state: "stopped" };
      },
      changed: () => undefined,
   });
   const setupFinished = vi.fn(() => void session.start());
   const flow: PreferenceFlow = new PreferenceFlow({
      path: join(folder, "preferences.json"),
      session,
      recorder: {
         get status() {
            return status;
         },
         setAudio: async () => undefined,
         updatePreferences: () => undefined,
         close: async () => undefined,
         switchSource: async () => undefined,
      },
      collections: { root: folder, pendingJobs: [], open: async () => undefined },
      sources: { cached: [], recent: [], list: async () => [], invalidate: () => undefined },
      shortcuts: { install: () => () => undefined },
      notices: { notice: vi.fn(), send: vi.fn(), refreshVisibility: vi.fn(), recording: { switching: vi.fn(), switched: vi.fn() } },
      presence: { update: () => undefined },
      usage: { endCapture: () => undefined, windowVisible: () => undefined },
      stats: { flush: async () => undefined, record: () => undefined },
      applyStartup: async () => undefined,
      windowShown: () => true,
      sourceChanged: () => undefined,
      extraClipsChanged: () => undefined,
      setupFinished,
      cleanUp: () => undefined,
      changed: () => undefined,
      state: () => ({}) as AppState,
      log: () => undefined,
   } as unknown as ConstructorParameters<typeof PreferenceFlow>[0]);
   await flow.load(folder);
   return { flow, session, setupFinished, starts };
}
const finished = { ...defaultPreferences, setupComplete: true };

describe("PreferenceFlow", () => {
   it("starts capture once when setup is finished twice in a row", async () => {
      const { flow, session, setupFinished, starts } = await harness();
      const setup = { ...finished, collection: folder };
      await Promise.all([flow.apply(setup, undefined), flow.apply({ ...setup, shortcut: "Alt+X" }, undefined)]);
      await session.settled();
      expect(setupFinished).toHaveBeenCalledOnce();
      expect(starts).toEqual(["Alt+X"]);
      expect(session.capturing).toBe(true);
   });
   it("reports setup as finished only when it was unfinished", async () => {
      const { flow, setupFinished } = await harness();
      await flow.apply({ ...defaultPreferences, collection: folder, clipSeconds: 30 }, undefined);
      expect(setupFinished).not.toHaveBeenCalled();
      await flow.apply({ ...finished, collection: folder }, undefined);
      await flow.apply({ ...finished, collection: folder, autoRecord: false }, undefined);
      await flow.apply({ ...finished, collection: folder, autoRecord: true }, undefined);
      expect(setupFinished).toHaveBeenCalledOnce();
   });
   it("brings capture back when another change is waiting behind the one that restarted it", async () => {
      const { flow, session, starts } = await harness();
      await flow.apply({ ...finished, collection: folder }, undefined);
      await session.settled();
      const running = flow.value;
      await Promise.all([
         flow.apply({ ...running, clipSeconds: 30 }, ["clipSeconds"], { restartCapture: true }),
         flow.apply({ ...running, shortcut: "Alt+X" }, ["shortcut"], { restartCapture: true }),
      ]);
      await session.settled();
      expect(starts).toEqual(["Alt+C", "Alt+X"]);
      expect(session.capturing).toBe(true);
   });
});
