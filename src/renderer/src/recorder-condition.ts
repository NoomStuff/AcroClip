import type { RecorderState } from "../../shared/types";
import type { NotificationInput } from "./notifications";

/** The recorder's ongoing problem. Its message also describes healthy progress, such as "Starting capture", so only a failed state counts. */
export function recorderCondition(recorder: Pick<RecorderState, "state" | "message" | "supported"> | undefined): NotificationInput | null {
   if (!recorder) return null;
   if (!recorder.supported) return { message: "Recorder unavailable", detail: "Reinstall AcroClip to capture clips.", tone: "error" };
   return recorder.state === "error" && recorder.message ? { message: recorder.message, tone: "error" } : null;
}
