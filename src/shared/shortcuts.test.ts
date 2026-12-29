import { describe, it, expect } from "vitest";
import { defaultPreferences } from "./defaults";
import { preferencesSchema } from "./validation";
import { bindingFor, extraClipClashes, globalShortcutProblem, releaseTakenDefaults, shortcutClashes, shortcutConflict, withToggleShortcut } from "./shortcuts";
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
   it("treats extra clip lengths as global shortcuts", () => {
      const preferences = {
         ...defaultPreferences,
         shortcut: "Alt+C",
         extraClips: [
            { seconds: 30, shortcut: "alt+c" },
            { seconds: 300, shortcut: "Control+Alt+Shift+C" },
         ],
      };
      expect(shortcutConflict(preferences, false)).toBe("Save clip and Save the last 0:30 use the same shortcut.");
      expect(shortcutClashes(preferences, "saveClip", false)).toEqual(["Save the last 0:30"]);
      expect(extraClipClashes(preferences, 1, false)).toEqual(["Start / stop capture"]);
   });
});

describe("withToggleShortcut", () => {
   it("gives up a default key that a chosen shortcut already uses", () => {
      const old = { ...defaultPreferences, shortcut: "F2", shortcuts: { seekBack: "PageUp" } };
      expect(shortcutConflict(old, false)).not.toBeNull();
      const kept = releaseTakenDefaults(old, false);
      expect(shortcutConflict(kept, false)).toBeNull();
      expect(kept).toMatchObject({ shortcut: "F2", shortcuts: { seekBack: "PageUp", renameClip: "", previousClip: "" } });
      expect(releaseTakenDefaults(defaultPreferences, false)).toBe(defaultPreferences);
   });
   it("leaves the clips overlay without a key when its default is the chosen clip key", () => {
      expect(bindingFor(defaultPreferences, "lastClips")).toBe("Alt+V");
      const kept = releaseTakenDefaults({ ...defaultPreferences, shortcut: "Alt+V" }, false);
      expect(bindingFor(kept, "lastClips")).toBe("");
      expect(shortcutConflict({ ...kept, shortcuts: withToggleShortcut(kept, false) }, false)).toBeNull();
   });
   it("keeps a binding the person set", () => {
      const shortcuts = { toggleRecording: "F10" };
      expect(withToggleShortcut({ shortcut: "Alt+F9", shortcuts }, false)).toBe(shortcuts);
   });
   it("skips a binding that clashes with the clip shortcut", () => {
      expect(withToggleShortcut({ shortcut: "Control+Alt+Shift+X", shortcuts: {} }, false)).toEqual({});
   });
});
