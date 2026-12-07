import { describe, it, expect } from "vitest";
import { defaultPreferences } from "./defaults";
import { preferencesSchema } from "./validation";
import { bindingFor, globalShortcutProblem, shortcutConflict, withToggleShortcut } from "./shortcuts";
describe("shortcut migration and global keys", () => {
   it("migrates old preferences without replacing the saved clip key", () => {
      const old = { ...defaultPreferences, collection: "/clips", shortcut: "Control+Shift+F9" };
      const saved = preferencesSchema.parse(old);
      expect(bindingFor(saved, "saveClip")).toBe(old.shortcut);
      expect(bindingFor(saved, "toggleRecording")).toBe("CommandOrControl+Alt+Shift+C");
      expect(shortcutConflict(saved, false)).toBeNull();
   });
   it("keeps global shortcuts from taking keys that type in every app", () => {
      for (const binding of ["4", "C", "Shift+4", "Space", "Left", "Enter"]) expect(globalShortcutProblem(binding)).toContain("block that key");
      for (const binding of ["Alt+C", "Control+4", "Command+Shift+F", "F13", "F8", "Shift+F9", "num4", "MediaPlayPause", "PrintScreen", ""])
         expect(globalShortcutProblem(binding)).toBeNull();
   });
});

describe("withToggleShortcut", () => {
   it("keeps a binding the person set", () => {
      const shortcuts = { toggleRecording: "F10" };
      expect(withToggleShortcut({ shortcut: "Alt+F9", shortcuts }, false)).toBe(shortcuts);
   });
   it("skips a binding that clashes with the clip shortcut", () => {
      expect(withToggleShortcut({ shortcut: "Control+Alt+Shift+X", shortcuts: {} }, false)).toEqual({});
   });
});
