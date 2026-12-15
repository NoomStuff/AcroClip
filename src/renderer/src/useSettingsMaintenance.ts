import { useState } from "react";
import { preferenceResetCopy, resetPartCopy, resetParts } from "../../shared/maintenance";
import { api, reportFeedback } from "./desktop";
import type { Run } from "./desktop";
import type { Ask, DialogRequest } from "./Dialog";

/** Log exports and the confirmed resets and clears in Settings' Advanced section. */
export function useSettingsMaintenance(run: Run, ask: Ask, flush: () => Promise<unknown>) {
   const [exporting, setExporting] = useState<"report" | "export" | null>(null);
   const exportLogs = (kind: "report" | "export") =>
      void run(async () => {
         setExporting(kind);
         try {
            if (kind === "report") {
               await api.reportBug();
               reportFeedback({ kind: "notice", message: "Logs saved to Downloads. Attach the zip to your report.", error: false, tone: "success" });
            } else if (await api.exportLogs()) reportFeedback({ kind: "notice", message: "Logs exported", error: false, tone: "success" });
         } finally {
            setExporting(null);
         }
      });
   const [maintaining, setMaintaining] = useState<"settings" | "cache" | "history" | "factory" | null>(null);
   const maintain = (task: NonNullable<typeof maintaining>, request: Omit<DialogRequest, "resolve" | "danger">, act: (ticked: string[]) => Promise<void>) =>
      void run(async () => {
         const answer = await ask({ ...request, danger: true });
         if (!answer) return;
         setMaintaining(task);
         try {
            await act(Array.isArray(answer) ? answer : []);
         } finally {
            setMaintaining(null);
         }
      });
   const resetSettings = () =>
      maintain(
         "settings",
         {
            title: "Reset settings?",
            detail: "Your collection folder, clips, tags and stats stay. This can't be undone.",
            confirm: "Reset",
            choices: [
               { id: "settings", ...preferenceResetCopy.settings, checked: true },
               { id: "setup", ...preferenceResetCopy.setup, checked: false },
            ],
         },
         async (ticked) => {
            const parts = { settings: ticked.includes("settings"), setup: ticked.includes("setup") };
            // A change still waiting to save would land on top of the defaults.
            await flush();
            await api.resetPreferences(parts);
            const reset = parts.settings && parts.setup ? "Settings and capture setup" : parts.settings ? "Settings" : "Capture setup";
            reportFeedback({ kind: "notice", message: `${reset} reset`, error: false, tone: "success" });
         }
      );
   const clearCache = () =>
      maintain(
         "cache",
         {
            title: "Clear the cache?",
            detail: "Thumbnails, hover previews and playback copies rebuild in the background. On a big library that takes a while.",
            confirm: "Clear cache",
         },
         async () => {
            await api.clearCache();
            reportFeedback({ kind: "notice", message: "Cache cleared. Thumbnails are rebuilding.", error: false, tone: "success" });
         }
      );
   const clearHistory = () =>
      maintain(
         "history",
         {
            title: "Clear usage history?",
            detail: "This can't be undone.",
            confirm: "Clear",
            choices: [
               { id: "logs", ...resetPartCopy.logs, checked: true },
               { id: "stats", ...resetPartCopy.stats, checked: false },
            ],
         },
         async (ticked) => {
            const parts = { logs: ticked.includes("logs"), stats: ticked.includes("stats") };
            await api.clearHistory(parts);
            const cleared = parts.logs && parts.stats ? "Logs and usage stats" : parts.logs ? "Logs" : "Usage stats";
            reportFeedback({ kind: "notice", message: `${cleared} cleared`, error: false, tone: "success" });
         }
      );
   const factoryReset = () =>
      maintain(
         "factory",
         {
            title: "Factory reset",
            detail: "AcroClip restarts afterwards. Your clips, tags and shareables aren't touched.",
            confirm: "Factory reset",
            choices: resetParts.map((id) => ({ id, ...resetPartCopy[id], checked: true })),
         },
         async (ticked) => {
            await flush();
            await api.factoryReset(resetParts.filter((part) => ticked.includes(part)));
         }
      );
   return { exporting, exportLogs, maintaining, resetSettings, clearCache, clearHistory, factoryReset };
}
