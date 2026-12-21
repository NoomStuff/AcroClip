import { Eraser, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import { preferenceResetCopy, resetPartCopy, resetParts } from "../../shared/maintenance";
import { api, reportFeedback } from "./desktop";
import type { Run } from "./desktop";
import type { Ask, DialogRequest } from "./Dialog";
import { finishTask, runTask } from "./tasks";

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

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
            } else if (await api.exportLogs()) finishTask("logs", "Exporting logs", "Logs exported");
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
            icon: RotateCcw,
            choices: [
               { id: "settings", ...preferenceResetCopy.settings, checked: true },
               { id: "setup", ...preferenceResetCopy.setup, checked: false },
            ],
         },
         async (ticked) => {
            const parts = { settings: ticked.includes("settings"), setup: ticked.includes("setup") };
            // A change still waiting to save would land on top of the defaults.
            await flush();
            const reset = parts.settings && parts.setup ? "settings and capture setup" : parts.settings ? "settings" : "capture setup";
            await runTask("reset", `Resetting ${reset}`, `${sentence(reset)} reset`, () => api.resetPreferences(parts));
         }
      );
   const clearCache = () =>
      maintain(
         "cache",
         {
            title: "Clear the cache?",
            detail: "Thumbnails, hover previews and playback copies rebuild in the background. On a big library that takes a while.",
            confirm: "Clear cache",
            icon: Eraser,
         },
         async () => {
            await runTask("cache", "Clearing cache", "Cache cleared", () => api.clearCache());
         }
      );
   const clearHistory = () =>
      maintain(
         "history",
         {
            title: "Clear usage history?",
            detail: "This can't be undone.",
            confirm: "Clear",
            icon: Eraser,
            choices: [
               { id: "logs", ...resetPartCopy.logs, checked: true },
               { id: "stats", ...resetPartCopy.stats, checked: false },
            ],
         },
         async (ticked) => {
            const parts = { logs: ticked.includes("logs"), stats: ticked.includes("stats") };
            const history = parts.logs && parts.stats ? "logs and usage stats" : parts.logs ? "logs" : "usage stats";
            await runTask("history", `Clearing ${history}`, `${sentence(history)} cleared`, () => api.clearHistory(parts));
         }
      );
   const factoryReset = () =>
      maintain(
         "factory",
         {
            title: "Factory reset",
            detail: "AcroClip restarts afterwards. Your clips, tags and shareables aren't touched.",
            confirm: "Factory reset",
            icon: Trash2,
            choices: resetParts.map((id) => ({ id, ...resetPartCopy[id], checked: true })),
         },
         async (ticked) => {
            await flush();
            await api.factoryReset(resetParts.filter((part) => ticked.includes(part)));
         }
      );
   return { exporting, exportLogs, maintaining, resetSettings, clearCache, clearHistory, factoryReset };
}
