import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HeldKeys, windowsHotkey, windowsKey } from "./held-keys";

beforeEach(() => vi.useFakeTimers({ toFake: ["performance"] }));
afterEach(() => vi.useRealTimers());

const hold = (keys: HeldKeys, times: number, every: number) =>
   Array.from({ length: times }, () => {
      vi.advanceTimersByTime(every);
      return keys.pressed("Alt+V");
   }).filter(Boolean).length;

it("runs once however long a key is held, and again as soon as it's let go", async () => {
   const releases: (() => void)[] = [];
   const keys = new HeldKeys(() => new Promise((resolve) => releases.push(resolve)));
   expect(keys.pressed("Alt+V")).toBe(true);
   expect(hold(keys, 1, 1000)).toBe(0);
   expect(hold(keys, 200, 33)).toBe(0);
   releases.shift()!();
   await Promise.resolve();
   vi.advanceTimersByTime(130);
   expect(keys.pressed("Alt+V")).toBe(true);
   expect(keys.pressed("Alt+C")).toBe(true);
});
it("doesn't stay stuck when the release is never reported", () => {
   const keys = new HeldKeys(() => new Promise(() => undefined));
   expect(keys.pressed("Alt+V")).toBe(true);
   vi.advanceTimersByTime(1200);
   expect(keys.pressed("Alt+V")).toBe(true);
});
it("only drops quick repeats where releases aren't known", () => {
   const keys = new HeldKeys(() => undefined);
   expect(keys.pressed("Alt+V")).toBe(true);
   expect(hold(keys, 30, 33)).toBe(0);
   expect(hold(keys, 2, 200)).toBe(2);
});
it("finds the Windows key behind an accelerator", () => {
   expect(["Alt+V", "CommandOrControl+Alt+Shift+C", "F13", "num4", "Control+Plus", "Alt+Nope"].map(windowsKey)).toEqual([
      0x56,
      0x43,
      0x7c,
      0x64,
      0xbb,
      undefined,
   ]);
});
it("finds the modifiers behind an accelerator the way Windows counts them", () => {
   expect(windowsHotkey("Alt+C")).toEqual({ key: 0x43, modifiers: 1 });
   expect(windowsHotkey("CommandOrControl+Alt+Shift+C")).toEqual({ key: 0x43, modifiers: 7 });
   expect(windowsHotkey("Command+F13")).toEqual({ key: 0x7c, modifiers: 8 });
   expect(windowsHotkey("Alt+Nope")).toBeUndefined();
});
