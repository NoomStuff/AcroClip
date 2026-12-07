import { describe, expect, it } from "vitest";
import { shortcutRegistry } from "../../shared/shortcuts";
import { settingGroups } from "./settings-catalog";

describe("settings catalog", () => {
   it("gives every setting exactly one home, including the ones Essentials repeats", () => {
      const homes = settingGroups.filter((group) => group.home).flatMap((group) => group.items);
      expect(new Set(homes).size).toBe(homes.length);
      for (const group of settingGroups.filter((item) => !item.home)) for (const id of group.items) if (id !== "qualityPreset") expect(homes).toContain(id);
   });

   it("lists every shortcut once", () => {
      const shortcuts = settingGroups
         .filter((group) => group.home)
         .flatMap((group) => group.items)
         .filter((id) => id.startsWith("shortcut:"));
      expect(shortcuts.toSorted()).toEqual(shortcutRegistry.map((item) => `shortcut:${item.id}`).toSorted());
   });
});
