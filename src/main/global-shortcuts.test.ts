import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import { GlobalShortcuts } from "./global-shortcuts";
import type { WindowsHotkey } from "./held-keys";

const electron = vi.hoisted(() => ({ callbacks: new Map<string, () => void>(), taken: new Set<string>() }));
vi.mock("electron", () => ({
   globalShortcut: {
      register: (accelerator: string, callback: () => void) => {
         if (electron.taken.has(accelerator)) return false;
         electron.callbacks.set(accelerator, callback);
         return true;
      },
      unregister: (accelerator: string) => electron.callbacks.delete(accelerator),
      unregisterAll: () => electron.callbacks.clear(),
   },
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => Object.defineProperty(process, "platform", { ...platform, value: "win32" }));
afterEach(() => {
   Object.defineProperty(process, "platform", platform);
   electron.callbacks.clear();
   electron.taken.clear();
});

const altC: WindowsHotkey = { key: 0x43, modifiers: 1 };
const altV: WindowsHotkey = { key: 0x56, modifiers: 1 };
function installed() {
   const preferences = { ...defaultPreferences, shortcut: "Alt+C", shortcuts: { toggleRecording: "", lastClips: "Alt+V" }, extraClips: [] };
   const action = vi.fn();
   const watchKeys = vi.fn<(keys: WindowsHotkey[]) => void>();
   const shortcuts = new GlobalShortcuts({
      enabled: true,
      portal: false,
      environment: {},
      preferences: () => preferences,
      action,
      saveLength: vi.fn(),
      keyReleased: () => new Promise(() => undefined),
      watchKeys,
      notices: { notice: vi.fn(), send: vi.fn() },
      log: vi.fn(),
   });
   shortcuts.install(preferences, null);
   return { shortcuts, action, watchKeys };
}

it("runs a shortcut that a game keeps from Windows", () => {
   const { shortcuts, action, watchKeys } = installed();
   expect(watchKeys).toHaveBeenLastCalledWith([altC, altV]);
   shortcuts.pressed({ ...altC, modifiers: 3 });
   expect(action).not.toHaveBeenCalled();
   shortcuts.pressed(altC);
   expect(action).toHaveBeenCalledExactlyOnceWith("saveClip");
});
it.each(["the watched key", "the shortcut"])("saves one clip when both report a press, with %s first", (first) => {
   const { shortcuts, action } = installed();
   const reports = [() => shortcuts.pressed(altC), () => electron.callbacks.get("Alt+C")!()];
   for (const report of first === "the shortcut" ? reports.toReversed() : reports) report();
   expect(action).toHaveBeenCalledExactlyOnceWith("saveClip");
});
it("leaves a key alone that another app took, and all of them while a shortcut is being recorded", () => {
   electron.taken.add("Alt+V");
   const { shortcuts, action, watchKeys } = installed();
   expect(watchKeys).toHaveBeenLastCalledWith([altC]);
   shortcuts.suspend(true);
   expect(watchKeys).toHaveBeenLastCalledWith([]);
   shortcuts.pressed(altC);
   expect(action).not.toHaveBeenCalled();
   shortcuts.suspend(false);
   expect(watchKeys).toHaveBeenLastCalledWith([altC]);
});
