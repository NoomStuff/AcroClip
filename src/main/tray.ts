import { Menu, type Tray } from "electron";
import { clipLengthLabel } from "../shared/shortcuts";
import type { RecorderState } from "../shared/types";

interface TrayActions {
   open: () => void;
   toggleRecording: () => void;
   saveClip: (seconds?: number) => void;
   copyLastClip: () => void;
   exit: () => void;
   showCapturing: (capturing: boolean) => void;
}

export function trayStatus(
   tray: Pick<Tray, "setToolTip" | "setContextMenu">,
   actions: TrayActions
): (status: RecorderState, starting: boolean, shorter?: readonly number[]) => void {
   let shown = "";
   let capturing: boolean | undefined;
   return (status, starting, shorter: readonly number[] = []) => {
      if ((status.state === "recording") !== capturing) {
         capturing = status.state === "recording";
         actions.showCapturing(capturing);
      }
      const active = status.state === "recording" || status.state === "waiting";
      const detail = status.portalPicking
         ? `Choosing a ${status.sourceKind === "app" ? "window" : "screen"} in the system picker`
         : status.state === "waiting"
           ? `Capture paused${status.message ? ` · ${status.message}` : ""}`
           : status.state === "error"
             ? status.message || "Capture stopped"
             : active
               ? "Capturing"
               : "";
      const next = JSON.stringify([detail, active, starting, shorter]);
      if (next === shown) return;
      shown = next;
      tray.setToolTip(detail ? `AcroClip · ${detail}` : "AcroClip");
      tray.setContextMenu(
         Menu.buildFromTemplate([
            { label: "Open AcroClip", click: actions.open },
            { label: active ? "Stop capturing" : "Start capturing", enabled: !starting, click: actions.toggleRecording },
            { label: "Save clip", enabled: active, click: () => actions.saveClip() },
            ...shorter.map((seconds) => ({ label: clipLengthLabel(seconds), enabled: active, click: () => actions.saveClip(seconds) })),
            { label: "Copy last clip", click: actions.copyLastClip },
            { type: "separator" },
            { label: "Exit", click: actions.exit },
         ])
      );
   };
}
