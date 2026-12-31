import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import { GlobalShortcuts } from "./global-shortcuts";
import type { WindowsHotkey } from "./held-keys";
import { problemHeading } from "./notice-routing";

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
function installed(saveClip = "Alt+C") {
   const preferences = { ...defaultPreferences, shortcut: saveClip, shortcuts: { toggleRecording: "", lastClips: "Alt+V" }, extraClips: [] };
   const action = vi.fn();
   const notice = vi.fn<(message: string) => void>();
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
      notices: { notice, send: vi.fn() },
      log: vi.fn(),
   });
   shortcuts.installSaved(preferences);
   return { shortcuts, action, watchKeys, notice };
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
it.each([
   ["another app took the keys", "Alt+C"],
   ["the key would be blocked everywhere", "C"],
])("gives the banner a title when %s", (_, key) => {
   electron.taken.add("Alt+C");
   const { notice } = installed(key);
   expect(notice).toHaveBeenCalledOnce();
   const heading = problemHeading(notice.mock.calls[0]![0]);
   expect(heading?.title).toBe("Couldn't set a shortcut");
   expect(heading?.detail).toContain("Save clip");
});
