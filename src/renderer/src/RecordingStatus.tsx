import { capturedApplicationName } from "../../shared/application-label";
import { AlertCircle, CirclePause, LoaderCircle, Monitor } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppState, CaptureSource } from "../../shared/types";
import { formatTime } from "./format";
import { api } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { useAudioWarning } from "./useAudioWarning";
import { useCondition } from "./notifications";
import { makeRoomEvent } from "./MakeRoom";
import { NotificationChips } from "./NotificationChips";
import { recorderCondition } from "./recorder-condition";
import { useTasks } from "./tasks";
import { JobChips, slideChildren, useJobChips, useUndoKey } from "./job-chips";
import type { JobChipItem } from "./job-chips";

const ringArc = 0.92;
/** Its edge moves a few pixels a second at most, so each of these steps is a fraction of a pixel. */
const ringStepMs = 1000 / 15;

/** Turns on a timer, because a running animation would redraw the window at the monitor's full refresh rate. */
function BufferRing({ fill, capacity, quiet }: { fill: number; capacity: number; quiet: boolean }) {
   const ring = useRef<SVGSVGElement>(null);
   const turned = useRef(0);
   const rolling = fill >= 1;
   useEffect(() => {
      if (!rolling || quiet) return;
      const turnMs = (Math.max(1, capacity) * 1000) / ringArc;
      let last = performance.now();
      const timer = window.setInterval(() => {
         const now = performance.now();
         turned.current = (turned.current + (now - last) / turnMs) % 1;
         last = now;
         if (ring.current) ring.current.style.rotate = `${turned.current}turn`;
      }, ringStepMs);
      return () => window.clearInterval(timer);
   }, [rolling, quiet, capacity]);
   return (
      <svg
         ref={ring}
         className="buffer-ring"
         viewBox="0 0 20 20"
         role="img"
         aria-label={`Replay memory ${Math.round(fill * 100)}% full${rolling ? ", rolling" : ""}`}
      >
         <circle cx="10" cy="10" r="8" fill="none" stroke="var(--line)" strokeWidth="2" />
         <circle
            className="buffer-ring-fill"
            cx="10"
            cy="10"
            r="8"
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2"
            strokeOpacity={fill > 0 ? 1 : 0}
            strokeLinecap="round"
            pathLength="100"
            strokeDasharray={`${ringArc * 100} 100`}
            strokeDashoffset={ringArc * 100 * (1 - fill)}
         />
      </svg>
   );
}

export function RecordingStatus({ state, quiet, audioMessage = "" }: { state: AppState | null; quiet: boolean; audioMessage?: string }) {
   const [sources, setSources] = useState<CaptureSource[]>([]);
   const sourceId = state?.recorder.sourceId;
   const applicationRecording = state?.recorder.state === "recording" && state.recorder.sourceKind === "app";
   useEffect(() => {
      if (!applicationRecording) return;
      let disposed = false;
      const unsubscribe = api.onEvent((event) => {
         if (event.type === "capture-sources") setSources(event.sources);
      });
      void api
         .sources()
         .then((value) => {
            if (!disposed) setSources(value);
         })
         .catch(() => undefined);
      return () => {
         disposed = true;
         unsubscribe();
      };
   }, [sourceId, applicationRecording]);
   const capacity = state?.preferences.clipSeconds ?? 60;
   const available = Math.max(0, Math.min(capacity, state?.recorder.availableSeconds ?? 0));
   const fill = capacity > 0 ? Math.min(1, available / capacity) : 0;
   const active = state?.recorder.state === "recording" && state.recorder.startingDetail === undefined;
   const recorder = state?.recorder;
   const captured = sources.find(
      (source) => source.id === sourceId || (source.kind === "app" && sourceId?.startsWith("window:") && source.id.split(":")[1] === sourceId.split(":")[1])
   );
   const appIcon = captured?.appIcon || state?.applicationIcons[captured?.applicationId ?? ""];
   const isApplication = recorder?.sourceKind === "app";
   const audioWarning = useAudioWarning(recorder?.audioWarning || audioMessage);
   const paused = recorder?.state === "waiting" && recorder.startingDetail === undefined;
   const picking = paused && recorder.portalPicking === true;
   const restarting = recorder?.restarting;
   const status =
      recorder && !recorder.supported
         ? "Capture unavailable"
         : restarting
           ? restarting === "source"
              ? "Switching source"
              : "Restarting capture"
           : active
             ? recorder?.message || "Capturing"
             : recorder?.state === "starting" || recorder?.startingDetail !== undefined
               ? "Starting capture"
               : picking
                 ? `Choosing a ${recorder.sourceKind === "app" ? "window" : "screen"}`
                 : paused
                   ? "Capture paused"
                   : recorder?.state === "error"
                     ? "Capture stopped"
                     : "Not capturing";
   const pauseReason = restarting ? "" : picking ? "In the system picker" : paused ? recorder?.message || "Waiting for the app" : "";
   const captureName = isApplication ? capturedApplicationName(recorder.sourceName) : recorder?.sourceName || "Desktop";
   useCondition("recorder", recorderCondition(recorder));
   useCondition("audio", audioWarning ? { message: audioWarning, tone: "warning" } : null);
   useCondition("history", active && recorder?.historyWarning ? { message: recorder.historyWarning, tone: "warning" } : null);
   useCondition(
      "storage",
      state?.storageWarning
         ? { message: state.storageWarning, detail: "Clips may not save.", tone: "warning", action: { label: "Free up space", event: makeRoomEvent } }
         : null
   );
   const pendingSaves = recorder?.pendingSaves ?? 0;
   const jobs = useJobChips(state?.jobs);
   const tasks = useTasks();
   // Job chips grow and shrink beside the notification chips, so those slide over instead of jumping.
   const right = useRef<HTMLDivElement>(null);
   const rightPlaces = useRef(new Map<string, number>());
   const slideRight = useCallback(() => {
      if (right.current) slideChildren(right.current, rightPlaces.current, (child) => child.dataset["slot"]);
   }, []);
   const chips: JobChipItem[] = [
      ...(pendingSaves > 0 ? [{ key: "saving", label: `Saving ${pendingSaves > 1 ? `${pendingSaves} clips` : "clip"}`, state: "active" as const }] : []),
      ...jobs,
      ...tasks,
   ];
   useUndoKey(tasks);
   return (
      <footer className={`status-strip ${recorder?.state === "error" ? "has-error" : ""}`}>
         <div key={`${status}|${pauseReason}`} className="status-primary">
            {paused && !restarting ? (
               <CirclePause size={13} />
            ) : restarting || recorder?.startingDetail !== undefined || recorder?.state === "starting" || !recorder ? (
               <LoaderCircle size={12} className="spin" />
            ) : recorder?.state === "error" ? (
               <AlertCircle size={13} />
            ) : (
               <span className={`status-dot ${active ? "recording" : ""}`} aria-hidden="true" />
            )}
            <span className="truncate" data-tooltip={status} data-tooltip-overflow="">
               {status}
            </span>
            {pauseReason && (
               <>
                  <span className="status-divider" />
                  <span className="status-secondary" data-tooltip={pauseReason} data-tooltip-overflow="">
                     {pauseReason}
                  </span>
               </>
            )}
            {recorder?.startingDetail && !restarting && recorder.startingDetail !== status && (
               <>
                  <span className="status-divider" />
                  <span className="status-secondary" data-tooltip={recorder.startingDetail} data-tooltip-overflow="">
                     {recorder.startingDetail}
                  </span>
               </>
            )}
            {active && !restarting && (
               <>
                  <span className="status-divider" />
                  <span className="status-secondary">
                     {isApplication ? <ApplicationIcon src={appIcon} size={14} /> : <Monitor size={14} />}
                     {captureName}
                  </span>
                  <span className="status-divider" />
                  <BufferRing fill={fill} capacity={capacity} quiet={quiet} />
                  <span className="tabular">{formatTime(available)} available</span>
               </>
            )}
         </div>
         <div className="status-right" ref={right}>
            <NotificationChips onLayout={slideRight} />
            <JobChips chips={chips} onLayout={slideRight} />
         </div>
      </footer>
   );
}
