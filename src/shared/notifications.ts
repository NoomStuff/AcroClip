import type { Preferences } from "./types";

// Games and apps come and go mid-game, so those never play a sound. A lost screen is a warning, which does.
export const notificationActions = {
   saveClip: { banner: "notificationSaveBanner", sound: "notificationSaveSound" },
   capture: { banner: "notificationCaptureBanner", sound: "notificationCaptureSound" },
   source: { banner: "notificationSourceBanner" },
   error: { banner: "notificationErrorBanner", sound: "notificationErrorSound" },
   updateReady: {},
} as const;

export type NotificationAction = keyof typeof notificationActions;
type ActionKeys<T> = T extends { banner: infer Banner; sound: infer Sound } ? Banner | Sound : T extends { banner: infer Banner } ? Banner : never;
export type NotificationPreferenceKey = ActionKeys<(typeof notificationActions)[NotificationAction]>;
export type NotificationEditableKey = Exclude<NotificationPreferenceKey, "notificationErrorBanner">;
export type NotificationPreferences = Pick<Preferences, NotificationPreferenceKey>;

export function notificationDelivery(preferences: NotificationPreferences, action: NotificationAction): { banner: boolean; sound: boolean } {
   const keys: { banner?: NotificationPreferenceKey; sound?: NotificationPreferenceKey } = notificationActions[action];
   return { banner: keys.banner ? preferences[keys.banner] : true, sound: keys.sound ? preferences[keys.sound] : false };
}

const mergedPreferences = {
   notificationCaptureBanner: ["notificationStartBanner", "notificationStopBanner"],
   notificationCaptureSound: ["notificationStartSound", "notificationStopSound"],
   notificationSourceBanner: ["notificationGameBanner", "notificationPauseBanner", "notificationResumeBanner"],
} as const;

export function migrateNotificationPreferences(value: unknown): Record<string, unknown> {
   const stored: Record<string, unknown> = typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
   const legacyBanner = stored["notifications"] !== "off";
   const legacySound = typeof stored["sound"] === "boolean" ? stored["sound"] : true;
   for (const [key, parts] of Object.entries(mergedPreferences)) {
      const known = parts.filter((part) => typeof stored[part] === "boolean");
      // Someone who kept one of the merged notifications still wants to hear about it.
      if (!(key in stored) && known.length) stored[key] = known.some((part) => stored[part] === true);
      for (const part of parts) delete stored[part];
   }
   delete stored["notificationGameLostBanner"];
   for (const keys of Object.values(notificationActions)) {
      if ("banner" in keys && !(keys.banner in stored)) stored[keys.banner] = legacyBanner;
      if ("sound" in keys && !(keys.sound in stored)) stored[keys.sound] = legacySound;
   }
   delete stored["notifications"];
   delete stored["sound"];
   stored["notificationErrorBanner"] = true;
   return stored;
}
