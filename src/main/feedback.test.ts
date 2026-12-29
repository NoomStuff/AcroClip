import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { Feedback } from "./feedback";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), exists: vi.fn(() => true), supported: vi.fn(() => true), show: vi.fn(), created: vi.fn(), on: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs", () => ({ existsSync: mocks.exists }));
vi.mock("electron", () => ({
   nativeImage: { createFromPath: () => ({ resize: () => ({ toDataURL: () => "data:image/png;base64,fallback" }) }) },
   Notification: class {
      static isSupported = mocks.supported;
      constructor(options: unknown) {
         mocks.created(options);
      }
      on = mocks.on;
      close = vi.fn();
      show = mocks.show;
   },
}));
const instances: Feedback[] = [];
afterEach(() => {
   for (const feedback of instances.splice(0)) feedback.close();
   vi.useRealTimers();
   vi.clearAllMocks();
   mocks.exists.mockReturnValue(true);
});
function fakeTimers() {
   vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate"] });
}
function elapse(ms: number) {
   vi.advanceTimersByTime(ms);
   vi.runOnlyPendingTimers();
}
function helperProcess() {
   const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
   vi.spyOn(child.stdin, "write");
   return child;
}
function helper() {
   const child = helperProcess();
   mocks.spawn.mockReturnValue(child);
   const warn = vi.fn<(message: string) => void>();
   const feedback = new Feedback("notifier", warn, "icon.png");
   instances.push(feedback);
   return { feedback, child, warn };
}
it("falls back to system notifications when the helper is missing", () => {
   const { feedback } = helper();
   mocks.exists.mockReturnValue(false);
   feedback.show("Clip saved");
   expect(mocks.spawn).not.toHaveBeenCalled();
   expect(mocks.show).toHaveBeenCalledOnce();
});
it.each(["error", "exit", "pipe"])("falls back once for the latest banner after a helper %s failure, then restarts it", (failure) => {
   const { feedback, child } = helper();
   feedback.show("Clip saving...", false, true);
   feedback.show("Clip saved");
   if (failure === "pipe") child.stdin.emit("error", new Error("Broken pipe"));
   else if (failure === "error") child.emit("error", new Error("Helper failed"));
   else child.emit("exit", 1);
   child.emit("exit", 1);
   expect(mocks.show).toHaveBeenCalledOnce();
   expect(child.kill).toHaveBeenCalledOnce();
   mocks.spawn.mockReturnValue(helperProcess());
   feedback.show("Recording stopped");
   expect(mocks.spawn).toHaveBeenCalledTimes(2);
   expect(mocks.show).toHaveBeenCalledOnce();
});
it("falls back on a display timeout even if the helper is alive", () => {
   fakeTimers();
   const { feedback, child } = helper();
   feedback.show("Clip saved");
   elapse(6000);
   expect(mocks.show).toHaveBeenCalledOnce();
   expect(child.kill).toHaveBeenCalledOnce();
});
it("falls back when the helper reports an invisible banner", () => {
   const { feedback, child } = helper();
   feedback.show("Saved");
   child.stdout.write('{"event":"shown","id":"1","visible":false}\n');
   expect(mocks.show).toHaveBeenCalledOnce();
});
it("falls back once for a correlated rendering failure", () => {
   const { feedback, child } = helper();
   feedback.show("Save failed", true);
   child.stdout.write('{"event":"failed","id":"1"}\n');
   child.emit("exit", 1);
   expect(mocks.show).toHaveBeenCalledOnce();
});
it("falls back when spawning the helper throws synchronously", () => {
   const { feedback } = helper();
   mocks.spawn.mockImplementationOnce(() => {
      throw new Error("Cannot start");
   });
   feedback.show("Saved");
   expect(mocks.show).toHaveBeenCalledOnce();
});
it("tries the helper again some time after repeated failures", () => {
   fakeTimers();
   const clock = vi.spyOn(performance, "now").mockReturnValue(0);
   const { feedback } = helper();
   for (let index = 0; index < 3; index++) {
      const child = helperProcess();
      mocks.spawn.mockReturnValue(child);
      feedback.show("Clip saved");
      child.emit("exit", 1);
   }
   feedback.show("Clip saved");
   expect(mocks.spawn).toHaveBeenCalledTimes(3);
   clock.mockReturnValue(5 * 60_000);
   mocks.spawn.mockReturnValue(helperProcess());
   feedback.show("Clip saved");
   expect(mocks.spawn).toHaveBeenCalledTimes(4);
   clock.mockRestore();
});
it("asks the Windows helper about exclusive fullscreen, and takes silence from an older one as no", async () => {
   const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
   Object.defineProperty(process, "platform", { ...platform, value: "win32" });
   try {
      const { feedback, child } = helper();
      feedback.start();
      const asked = feedback.exclusiveFullscreen();
      child.stdout.write('{"event":"exclusive","owned":true}\n');
      expect(await asked).toBe(true);
      expect(await feedback.exclusiveFullscreen()).toBe(false);
      feedback.takeFocus(Buffer.from([0x34, 0x12, 0, 0, 0, 0, 0, 0]));
      expect(child.stdin.write).toHaveBeenLastCalledWith('{"action":"take-focus","window":4660}\n');
      const released = feedback.keyReleased(0x56);
      child.stdout.write('{"event":"released","key":86}\n');
      await released;
   } finally {
      Object.defineProperty(process, "platform", platform);
   }
});
it("tells the Windows helper which keys to watch, also after it restarts", () => {
   const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
   Object.defineProperty(process, "platform", { ...platform, value: "win32" });
   try {
      const { feedback, child } = helper();
      const pressed = vi.fn();
      feedback.keyPressed = pressed;
      const watch = '{"action":"watch","keys":[{"key":67,"modifiers":1}]}\n';
      feedback.watchKeys([{ key: 67, modifiers: 1 }]);
      feedback.start();
      expect(child.stdin.write).toHaveBeenCalledWith(watch);
      child.stdout.write('{"event":"pressed","key":67,"modifiers":1}\n');
      expect(pressed).toHaveBeenCalledExactlyOnceWith({ key: 67, modifiers: 1 });
      child.emit("exit", 1);
      const next = helperProcess();
      mocks.spawn.mockReturnValue(next);
      feedback.start();
      expect(next.stdin.write).toHaveBeenCalledWith(watch);
   } finally {
      Object.defineProperty(process, "platform", platform);
   }
});
