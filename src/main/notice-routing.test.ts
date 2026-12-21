import { describe, expect, it } from "vitest";
import { captureErrorReport } from "./notice-routing";

describe("capture action errors", () => {
   const healthy = { handled: false, errored: false, reported: false };

   it("reports failed saves once on the banner", () => {
      expect(captureErrorReport("The drive is full", { save: true, timedOut: false }, healthy)).toMatchObject({
         type: "critical",
         detail: "The drive is full",
         key: "save",
      });
   });

   it("does not claim a timed-out save failed, because it may still land", () => {
      const report = captureErrorReport("Capture didn't respond in time.", { save: true, timedOut: true }, healthy);
      expect(report).toMatchObject({ type: "critical", detail: "", key: "save-timeout" });
      expect(report).not.toMatchObject({ title: expect.stringMatching(/couldn't save/i) });
   });
});
