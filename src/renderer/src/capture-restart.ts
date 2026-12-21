import { RotateCcw } from "lucide-react";
import { requiresCaptureRestart } from "../../shared/capture-restart";
import type { AppState, Preferences, RecorderState } from "../../shared/types";
import { api } from "./desktop";
import type { Ask } from "./Dialog";

let agreed = false;
let asking: Promise<boolean> | null = null;

export const captureRunning = (state: RecorderState["state"]) => state === "recording" || state === "waiting" || state === "starting";

export async function confirmCaptureRestart(ask: Ask): Promise<boolean> {
   if (agreed) return true;
   asking ??= ask({
      title: "Restart capture?",
      detail: "This change applies by restarting capture, which clears footage you haven't saved.",
      confirm: "Restart capture",
      icon: RotateCcw,
      cancel: "Take me back",
   })
      .then((answer) => (agreed = answer === true))
      .finally(() => {
         asking = null;
      });
   return asking;
}

export async function savePreferencesConfirmed(
   current: Preferences,
   next: Preferences,
   recorderState: RecorderState["state"],
   ask: Ask
): Promise<AppState | null> {
   const restartCapture = captureRunning(recorderState) && requiresCaptureRestart(current, next);
   if (restartCapture && !(await confirmCaptureRestart(ask))) return null;
   return api.savePreferences(next, undefined, { restartCapture });
}
