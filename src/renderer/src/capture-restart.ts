import { requiresCaptureRestart } from "../../shared/capture-restart";
import type { AppState, Preferences, RecorderState } from "../../shared/types";
import { api } from "./desktop";
import type { Ask } from "./Dialog";

let agreed = false;
let asking: Promise<boolean> | null = null;

export const captureRunning = (state: RecorderState["state"]) => state === "recording" || state === "waiting" || state === "starting";

/** Asks before a change restarts capture, once per session. Agreeing once covers later changes. */
export async function confirmCaptureRestart(ask: Ask): Promise<boolean> {
   if (agreed) return true;
   // Changes made while the question is open share its answer.
   asking ??= ask({
      title: "Restart capture?",
      detail: "This change applies by restarting capture, which clears footage you haven't saved.",
      confirm: "Restart capture",
      cancel: "Take me back",
   })
      .then((answer) => (agreed = answer === true))
      .finally(() => {
         asking = null;
      });
   return asking;
}

/** Saves a change made outside Settings. Resolves to null when the user backs out of the restart it needs. */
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
