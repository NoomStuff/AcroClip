import { describe, expect, it } from "vitest";
import { defaultPreferences } from "./defaults";
import { resetPreferenceGroups } from "./maintenance";
import type { Preferences } from "./types";

const customized: Preferences = {
   ...defaultPreferences,
   collection: "/clips",
   setupComplete: true,
   clipSeconds: 45,
   sourceKind: "app",
   sourceId: "game",
   shareSizeMB: 8,
   notificationCaptureSound: false,
   filenameTemplate: "{date} {source}",
};

describe("resetPreferenceGroups", () => {
   it("resets everything but the collection when both are chosen", () => {
      expect(resetPreferenceGroups(customized, { settings: true, setup: true })).toEqual({ ...defaultPreferences, collection: "/clips" });
   });
});
