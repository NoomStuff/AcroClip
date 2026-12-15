import { app, dialog, session, shell } from "electron";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Preferences } from "../../shared/types";
import { bugReportUrl, logArchiveName } from "../../shared/diagnostics";
import { factoryResetDetail, type ResetPart } from "../../shared/maintenance";
import { summarizeStats } from "../../shared/stats-summary";
import { historyPartsSchema, rendererErrorSchema, resetPartsSchema } from "../../shared/validation";
import type { CollectionService } from "../collection";
import type { Diagnostics, LogLevel } from "../diagnostics";
import { errorMessage } from "../error-message";
import type { ExitFlow } from "../exit-flow";
import { openExternal } from "../launch-environment";
import type { MainWindow } from "../main-window";
import type { StatsLog } from "../stats";
import type { SystemDiagnostics } from "../system-diagnostics";
import type { IpcRouter } from "./router";

export interface MaintenanceIpcOptions {
   collections: CollectionService;
   stats: StatsLog;
   diagnostics: Diagnostics;
   report: SystemDiagnostics;
   exit: Pick<ExitFlow, "exit">;
   window: MainWindow;
   preferences: () => Preferences;
   preferencePath: string;
   captureActive: () => boolean;
   currentScreen: () => string | undefined;
   installedAt: Promise<number>;
   applyStartup: (enabled: boolean) => Promise<void>;
   /** Off in tests, which check the reset without a new app taking over. */
   relaunch: boolean;
   log: (message: string, level?: LogLevel) => void;
}

export function clearBrowserCache() {
   return Promise.all([session.defaultSession.clearCache(), session.defaultSession.clearCodeCaches({})]);
}

export function registerMaintenanceIpc(router: IpcRouter, options: MaintenanceIpcOptions): void {
   const { collections, stats, diagnostics, report, log } = options;

   async function factoryReset(parts: readonly ResetPart[]): Promise<void> {
      const root = collections.root;
      const steps: Record<ResetPart, () => Promise<unknown>> = {
         stats: async () => root && (await stats.clear(root)),
         cache: async () => {
            await clearBrowserCache();
            if (root) for (const folder of ["thumbnails", "playback"]) await rm(join(root, ".acroclip", folder), { recursive: true, force: true });
         },
         layout: () => session.defaultSession.clearStorageData({ storages: ["localstorage"] }),
         settings: async () => {
            if (options.preferences().startWithOS) await options.applyStartup(false);
            for (const path of [options.preferencePath, `${options.preferencePath}.bak`]) await rm(path, { force: true });
         },
         logs: () => diagnostics.clear(),
      };
      // Logs go last, so the other steps' failures still reach them.
      for (const part of [...parts.filter((part) => part !== "logs"), ...parts.filter((part) => part === "logs")]) {
         try {
            await steps[part]();
         } catch (error) {
            log(`maintenance: factory reset of ${part} failed: ${errorMessage(error)}`, "error");
         }
      }
   }

   router.handle("clearCache", async () => {
      if (options.captureActive()) throw new Error("Stop capturing before clearing the cache.");
      await clearBrowserCache();
      await collections.clearCache();
      log("maintenance: cache cleared");
   });
   router.handle("clearHistory", async (value) => {
      const parts = historyPartsSchema.parse(value);
      if (parts.stats && collections.root) await stats.clear(collections.root);
      if (parts.logs) await diagnostics.clear();
      log(`maintenance: cleared ${[parts.logs ? "logs" : "", parts.stats ? "usage stats" : ""].filter(Boolean).join(" and ")}`, "warn");
   });
   router.handle("factoryReset", async (value) => {
      const parts = resetPartsSchema.parse(value);
      const message = {
         type: "warning" as const,
         title: "Factory reset",
         message: "Reset AcroClip?",
         detail: factoryResetDetail(parts),
         buttons: ["Cancel", "Reset and restart"],
         defaultId: 0,
         cancelId: 0,
      };
      const window = options.window.current;
      const { response } = await (window ? dialog.showMessageBox(window, message) : dialog.showMessageBox(message));
      if (response !== 1) return false;
      const exited = await options.exit.exit(async () => {
         log(`maintenance: factory reset of ${parts.join(", ")}`, "warn");
         await factoryReset(parts);
      });
      if (!exited) return false;
      if (options.relaunch) app.relaunch();
      app.quit();
      return true;
   });
   router.handle("statsSummary", async (from) => {
      const since = z.number().int().min(0).optional().parse(from);
      const events = collections.root ? await stats.read(collections.root) : [];
      // Older logs don't say which monitor or capture mode a save used; the setup in use now is the guess.
      const current = options.currentScreen();
      return summarizeStats(events, collections.clips, {
         ...(since === undefined ? {} : { from: since }),
         installedAt: await options.installedAt,
         assume: { auto: options.preferences().sourceKind === "auto", ...(current ? { screen: current } : {}) },
      });
   });
   router.handle("reportError", (value) => {
      const error = rendererErrorSchema.parse(value);
      log(`renderer ${error.kind}: ${error.message}${error.stack ? `\n${error.stack}` : ""}${error.source ? `\n${error.source}` : ""}`, "error");
   });
   router.handle("exportLogs", async () => {
      const picked = await dialog.showSaveDialog({
         title: "Export logs",
         defaultPath: join(report.exportDirectory(), logArchiveName(new Date())),
         filters: [{ name: "ZIP archive", extensions: ["zip"] }],
      });
      if (picked.canceled || !picked.filePath) return null;
      await report.writeArchive(picked.filePath);
      shell.showItemInFolder(picked.filePath);
      return picked.filePath;
   });
   router.handle("reportBug", async () => {
      const directory = report.exportDirectory();
      const name = logArchiveName(new Date());
      const path = join(directory, name);
      await mkdir(directory, { recursive: true });
      await report.writeArchive(path);
      shell.showItemInFolder(path);
      await openExternal(bugReportUrl({ version: app.getVersion(), archive: name }));
      return path;
   });
}
