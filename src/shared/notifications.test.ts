import { expect, it } from "vitest";
import { defaultPreferences } from "./defaults";
import { migrateNotificationPreferences, notificationDelivery } from "./notifications";
import { preferencesSchema } from "./validation";

it("does not let a disabled save notification suppress error banners", () => {
   const preferences = { ...defaultPreferences, notificationSaveBanner: false, notificationSaveSound: false, notificationErrorSound: false };
   expect(notificationDelivery(preferences, "saveClip")).toEqual({ banner: false, sound: false });
   expect(notificationDelivery(preferences, "error")).toEqual({ banner: true, sound: false });
});
it("rejects attempts to disable error banners at the settings boundary", () => {
   expect(preferencesSchema.safeParse({ ...defaultPreferences, collection: "clips", notificationErrorBanner: false }).success).toBe(false);
});
it("merges the old separate notification choices", () => {
   const stored = {
      notificationStartBanner: false,
      notificationStopBanner: false,
      notificationStartSound: true,
      notificationStopSound: false,
      notificationGameBanner: false,
      notificationGameLostBanner: true,
      notificationPauseBanner: false,
      notificationResumeBanner: false,
   };
   const migrated = migrateNotificationPreferences(stored);
   expect(migrated).toEqual({
      notificationCaptureBanner: false,
      notificationCaptureSound: true,
      notificationSourceBanner: false,
      notificationSaveBanner: true,
      notificationSaveSound: true,
      notificationErrorBanner: true,
      notificationErrorSound: true,
   });
   expect(migrateNotificationPreferences(migrated)).toEqual(migrated);
});
