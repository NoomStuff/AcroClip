import { dialog } from "electron";
import { z } from "zod";
import type { AppState, Preferences } from "../../shared/types";
import { resetPreferenceGroups } from "../../shared/maintenance";
import { preferenceKeysSchema, preferenceResetSchema } from "../../shared/validation";
import type { LogLevel } from "../diagnostics";
import type { ClipOverlay } from "../clip-overlay";
import type { ExitFlow } from "../exit-flow";
import type { MainWindow } from "../main-window";
import type { PreferenceFlow } from "../preference-flow";
import { mergePreferenceChanges } from "../preferences";
import type { Updates } from "../updates";
import type { IpcRouter } from "./router";

interface AppIpcOptions {
   state: () => AppState;
   preferences: PreferenceFlow;
   /** Capture runs or saves, which resetting the capture setup would cut off. */
   captureBusy: () => boolean;
   updates: Updates;
   exit: ExitFlow;
   window: MainWindow;
   overlay: ClipOverlay;
   openClip: (clipId: string) => void;
   log: (message: string, level?: LogLevel) => void;
}

const windowAction = z.enum(["minimize", "maximize", "close"]);

/** The window itself, preferences, updates and exit. */
export function registerAppIpc(router: IpcRouter, { state, preferences, captureBusy, updates, exit, window, overlay, openClip, log }: AppIpcOptions): void {
   router.handle("state", () => state());
   router.handle("chooseFolder", async () => {
      const picked = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"], defaultPath: preferences.value.collection });
      return picked.canceled ? null : (picked.filePaths[0] ?? null);
   });
   router.handle("savePreferences", (value, changedKeys, options) =>
      preferences.apply(value, changedKeys, {
         restartCapture: z.object({ restartCapture: z.boolean().optional() }).optional().parse(options)?.restartCapture === true,
      })
   );
   router.handle("autosavePreferences", (value, changedKeys) => preferences.autosave(value, preferenceKeysSchema.parse(changedKeys)));
   router.handle("resetPreferences", (value) => {
      const parts = preferenceResetSchema.parse(value);
      return preferences.change(() => {
         const current: Preferences = preferences.value;
         if (parts.setup && captureBusy()) throw new Error("Stop capturing before you reset capture settings.");
         log(`maintenance: reset ${[parts.settings ? "settings" : "", parts.setup ? "capture setup" : ""].filter(Boolean).join(" and ")}`, "warn");
         return mergePreferenceChanges(current, resetPreferenceGroups(current, parts), undefined);
      });
   });
   router.handle("checkUpdate", () => updates.check());
   router.handle("downloadUpdate", () => updates.download());
   router.handle("revealUpdate", () => updates.reveal());
   router.handle("openUpdateRelease", () => updates.release());
   router.handle("installUpdate", () => updates.install({ prepare: exit.prepareUpdate, recover: exit.recoverUpdate }));
   router.handle("exit", () => exit.request());
   router.handle("overlay", () => overlay.view());
   router.on("closeOverlay", () => overlay.close());
   router.handle("openClip", (id) => openClip(z.string().parse(id)));
   router.on("window", (_event, value) => {
      const current = window.current;
      const action = windowAction.safeParse(value);
      if (!current || !action.success) return;
      if (action.data === "minimize") current.minimize();
      else if (action.data === "maximize") {
         if (current.isMaximized()) current.unmaximize();
         else current.maximize();
      } else current.close();
   });
   router.on("pageVisibility", (_event, hidden) => {
      if (typeof hidden === "boolean") window.setPageHidden(hidden);
   });
}
