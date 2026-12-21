import { describe, expect, it } from "vitest";
import { recorderCondition } from "./recorder-condition";

describe("recorderCondition", () => {
   it.each([
      ["starting", "Starting capture"],
      ["waiting", "Waiting for the screen"],
      ["recording", "Capturing screen fallback"],
      ["stopped", ""],
   ] as const)("doesn't report healthy %s capture as a problem", (state, message) => {
      expect(recorderCondition({ state, message, supported: true })).toBeNull();
   });

   it("reports why capture failed", () => {
      expect(recorderCondition({ state: "error", message: "The selected screen is unavailable", supported: true })).toEqual({
         message: "The selected screen is unavailable",
         tone: "error",
      });
   });

   it("reports a missing recorder in any state", () => {
      expect(recorderCondition({ state: "stopped", message: "", supported: false })?.message).toBe("Recorder unavailable");
   });
});
