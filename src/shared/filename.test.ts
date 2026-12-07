import { describe, expect, it } from "vitest";
import { defaultPreferences } from "./defaults";
import { previewFilename, validFilenameTemplate, filenameTemplateWarning } from "./filename";

describe("custom recording filenames", () => {
   it("rejects folder paths, unsupported tokens, and control characters", () => {
      for (const template of ["../{source}", "Clips\\{date}", "{unknown}", "{source", "Title\n{time}", " "])
         expect(validFilenameTemplate(template)).toBe(false);
      expect(validFilenameTemplate("{source} on {date} at {time}")).toBe(true);
   });
   it("warns about names that repeat without weakening overwrite protection", () => {
      expect(filenameTemplateWarning("{source} {date}")).toContain("same name");
      expect(filenameTemplateWarning("{source} {time}")).toContain("different days");
      expect(filenameTemplateWarning("{source} {date} {time}")).toBe("");
      expect(filenameTemplateWarning("../invalid")).toBe("");
      // Separate date and time fields count as the whole date and time.
      expect(filenameTemplateWarning("{source}_{year}{month}{day}_{hour}{minute}{second}")).toBe("");
      expect(filenameTemplateWarning("{source} {year}{month}{day} {hour}{minute}")).toContain("same name");
      expect(filenameTemplateWarning("{source} {weekday} {time}")).toContain("different days");
   });
   it("replaces a Windows reserved name with a safe one", () => {
      expect(filenameTemplateWarning("CON")).not.toBe("");
      expect(validFilenameTemplate("CON")).toBe(true);
      expect(previewFilename({ filenamePreset: "custom", filenameTemplate: "CON" }, "Game", new Date())).toBe("Clip.mp4");
   });
   it("sanitizes captured window titles without adding IDs", () => {
      const preferences = { ...defaultPreferences, filenamePreset: "custom" as const, filenameTemplate: "{date} - {source}" };
      const filename = previewFilename(preferences, "../../Game: title", new Date(2026, 9, 8, 12, 0, 0));
      expect(filename).not.toContain("/");
      expect(filename).not.toContain(":");
      expect(filename).toBe("2026-10-08 - .._.._Game_ title.mp4");
   });
});
