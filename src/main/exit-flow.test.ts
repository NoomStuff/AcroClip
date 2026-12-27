import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExitFlow } from "./exit-flow";

const { ask } = vi.hoisted(() => ({ ask: vi.fn<(options: { message: string }) => Promise<{ response: number }>>() }));
vi.mock("electron", () => ({ app: { quit: vi.fn() }, dialog: { showMessageBox: ask } }));
vi.mock("./splash", () => ({ fadeForExit: vi.fn() }));

function exitWhileCapturing() {
   const session = { closing: false, capturing: true };
   const recorder = { status: { pendingSaves: 0 }, stop: vi.fn(async () => undefined), close: vi.fn(async () => undefined) };
   const settled = async () => undefined;
   const usage = { endCapture: vi.fn(), windowVisible: vi.fn() };
   const checkpoint = { settle: vi.fn(settled) };
   const flow = new ExitFlow({
      session: Object.assign(session, {
         beginExit: () => void (session.closing = true),
         reopen: () => void (session.closing = false),
         settled,
         active: true,
         start: settled,
      }),
      preferencesSettled: settled,
      saves: { merging: false, mergesSettled: settled },
      recorder,
      collections: { finishFileChanges: settled, pendingJobs: [], runner: { settled } },
      window: { current: null, hide: () => undefined },
      usage,
      checkpoint,
      log: () => undefined,
   } as unknown as ConstructorParameters<typeof ExitFlow>[0]);
   return { flow, session, recorder, usage, checkpoint };
}

describe("exiting while capturing", () => {
   beforeEach(() => void ask.mockReset());

   it("records the session before an update replaces the app", async () => {
      const { flow, usage, checkpoint } = exitWhileCapturing();
      expect(await flow.prepareUpdate(() => undefined)).toBe(true);
      expect(usage.endCapture).toHaveBeenCalledExactlyOnceWith("exit");
      expect(checkpoint.settle).toHaveBeenCalledAfter(usage.windowVisible);
   });

   it("keeps taking clips until the person answers, and finishes one saved meanwhile", async () => {
      const { flow, session, recorder } = exitWhileCapturing();
      ask.mockImplementationOnce(async () => {
         expect(session.closing).toBe(false);
         recorder.status.pendingSaves = 1;
         return { response: 0 };
      });
      ask.mockImplementationOnce(async ({ message }) => {
         expect(message).toBe("1 clip is still saving");
         expect(session.closing).toBe(true);
         return { response: 0 };
      });
      expect(await flow.prepare()).toBe(true);
      expect(recorder.close).toHaveBeenCalledExactlyOnceWith();
      expect(session.closing).toBe(true);
   });

   it("keeps capturing when the person changes their mind", async () => {
      const { flow, session, recorder } = exitWhileCapturing();
      ask.mockResolvedValueOnce({ response: 1 });
      expect(await flow.prepare()).toBe(false);
      expect(recorder.close).not.toHaveBeenCalled();
      expect(session.closing).toBe(false);
   });
});
