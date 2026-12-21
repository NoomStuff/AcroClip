import { capturedApplicationName } from "../../shared/application-label";
import { Popover } from "./Popover";
import { AlertCircle, ChevronDown, CirclePause, LoaderCircle, Monitor, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AppState, CaptureSource } from "../../shared/types";
import { age, formatTime } from "./format";
import { api } from "./desktop";
import { ApplicationIcon } from "./ApplicationIcon";
import { useAudioWarning } from "./useAudioWarning";
import { IconButton } from "./ui";
import {
   chipGroups,
   clearAll,
   closeOpen,
   dismiss,
   toggleOpen,
   useCondition,
   useNotifications,
   type NotificationEntry,
   type NotificationTone,
} from "./notifications";
import { closePinned, glide, chipTargets, popIn, sweepOut } from "./notification-motion";
import { NotificationIcon } from "./NotificationToast";
import { useTasks } from "./tasks";
import { JobChips, slideChildren, useJobChips } from "./job-chips";
import type { JobChipItem } from "./job-chips";

const ringArc = 0.92;

export function RecordingStatus({ state, audioMessage = "" }: { state: AppState | null; audioMessage?: string }) {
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
   useCondition(
      "recorder",
      recorder && !recorder.supported
         ? { message: "Recorder unavailable", detail: "Reinstall AcroClip to capture clips.", tone: "error" }
         : recorder && !active && recorder.state !== "waiting" && recorder.message && recorder.message !== status
           ? { message: recorder.message, tone: "error" }
           : null
   );
   useCondition("audio", audioWarning ? { message: audioWarning, tone: "warning" } : null);
   useCondition("history", active && recorder?.historyWarning ? { message: recorder.historyWarning, tone: "warning" } : null);
   useCondition("storage", state?.storageWarning ? { message: state.storageWarning, tone: "warning" } : null);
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
                  <svg
                     className={`buffer-ring${fill >= 1 ? " rolling" : ""}`}
                     style={{ animationDuration: `${Math.max(1, capacity) / ringArc}s` }}
                     viewBox="0 0 20 20"
                     role="img"
                     aria-label={`Replay memory ${Math.round(fill * 100)}% full${fill >= 1 ? ", rolling" : ""}`}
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

const toneNames: Record<NotificationTone, [string, string]> = {
   error: ["error", "errors"],
   warning: ["warning", "warnings"],
   success: ["message", "messages"],
};
const countLabel = (tone: NotificationTone, count: number) => `${count} ${toneNames[tone][count === 1 ? 0 : 1]}`;

function NotificationChips({ onLayout }: { onLayout: () => void }) {
   const { entries, open } = useNotifications();
   const groups = chipGroups(entries);
   const [logOpen, setLogOpen] = useState(false);
   const closeLog = useCallback(() => setLogOpen(false), []);
   const area = useRef<HTMLDivElement>(null);
   const places = useRef(new Map<string, { x: number; y: number }>());
   const total = groups.reduce((sum, group) => sum + group.entries.length, 0);
   useLayoutEffect(() => {
      chipTargets.clear();
      const element = area.current;
      if (!element) return;
      const origin = element.getBoundingClientRect();
      for (const chip of Array.from(element.querySelectorAll<HTMLElement>(".notification-chip"))) {
         const tone = chip.dataset["tone"] as NotificationTone | undefined;
         if (tone) chipTargets.set(tone, new DOMRect(origin.left + chip.offsetLeft, origin.top + chip.offsetTop, chip.offsetWidth, chip.offsetHeight));
      }
      for (const chip of Array.from(element.querySelectorAll<HTMLElement>(".notification-chip")))
         if (!places.current.has(chip.dataset["tone"] ?? "") && !chip.classList.contains("awaiting")) popIn(chip);
      glide(element, places.current, (child) => child.dataset["tone"]);
   });
   useLayoutEffect(onLayout);
   useEffect(() => {
      if (total < 2) setLogOpen(false);
   }, [total]);
   const opened = entries.find((entry) => entry.id === open);
   useEffect(() => {
      if (!opened) return;
      const outside = (event: PointerEvent) => {
         if (event.target instanceof Element && !event.target.closest(".toast, .notification-area, .notification-log-popover"))
            closePinned(opened.id, opened.tone, closeOpen);
      };
      document.addEventListener("pointerdown", outside);
      return () => document.removeEventListener("pointerdown", outside);
   }, [opened]);
   if (!groups.length) return null;
   const toggle = (entry: NotificationEntry) => {
      if (open === entry.id) return closePinned(entry.id, entry.tone, closeOpen);
      const current = entries.find((item) => item.id === open);
      if (current) closePinned(current.id, current.tone, closeOpen);
      toggleOpen(entry.id);
   };
   const [primary, ...others] = groups;
   const newest = primary!.entries[0]!;
   return (
      <div className="notification-area" ref={area} data-slot="notifications">
         {[...others].reverse().map(({ tone, entries: group }) => (
            <div key={tone} className="notification-chip" data-tone={tone} data-notification-chip={group.map((entry) => entry.id).join(" ")}>
               {group.length === 1 ? (
                  <button
                     className={`notification-chip-main${open === group[0]!.id ? " holding" : ""}`}
                     aria-label={`Notification: ${group[0]!.title}`}
                     aria-expanded={open === group[0]!.id}
                     data-tooltip={group[0]!.title}
                     onClick={() => toggle(group[0]!)}
                  >
                     <NotificationIcon tone={tone} size={12} />
                     <ChevronDown className="notification-chip-collapse" size={13} aria-hidden="true" />
                  </button>
               ) : (
                  <button
                     className="notification-chip-main"
                     aria-label={`${countLabel(tone, group.length)}, show all`}
                     aria-expanded={logOpen}
                     onClick={() => setLogOpen((value) => !value)}
                  >
                     <NotificationIcon tone={tone} size={12} />
                     <span className="tabular">{group.length}</span>
                  </button>
               )}
            </div>
         ))}
         <div
            key={primary!.tone}
            className="notification-chip primary"
            data-tone={primary!.tone}
            data-notification-chip={primary!.entries.map((entry) => entry.id).join(" ")}
         >
            <button
               className={`notification-chip-main${open === newest.id ? " holding" : ""}`}
               data-tooltip={open === newest.id ? undefined : newest.detail ? `${newest.title}. ${newest.detail}` : newest.title}
               aria-label={`Notification: ${newest.title}`}
               aria-expanded={open === newest.id}
               onClick={() => toggle(newest)}
            >
               <NotificationIcon tone={newest.tone} size={12} />
               <span className="truncate">{newest.title}</span>
               <ChevronDown className="notification-chip-collapse" size={13} aria-hidden="true" />
            </button>
            {primary!.entries.length > 1 && (
               <button
                  className="notification-chip-count"
                  aria-label={`${countLabel(primary!.tone, primary!.entries.length)}, show all`}
                  aria-expanded={logOpen}
                  onClick={() => setLogOpen((value) => !value)}
               >
                  <span key={primary!.entries.length} className="tabular">
                     +{primary!.entries.length - 1}
                  </span>
               </button>
            )}
         </div>
         <Popover open={logOpen} anchor={area} onClose={closeLog} label="Notification log" className="notification-log-popover" placement="above" align="end">
            <NotificationLog entries={groups.flatMap((group) => group.entries)} close={closeLog} show={(entry) => open !== entry.id && toggle(entry)} />
         </Popover>
      </div>
   );
}

function NotificationLog({ entries, close, show }: { entries: NotificationEntry[]; close: () => void; show: (entry: NotificationEntry) => void }) {
   return (
      <>
         <div className="notification-log-entries">
            {entries.map((entry) => (
               <div key={entry.id} className={`notification-log-row ${entry.tone}`}>
                  <NotificationIcon tone={entry.tone} size={13} />
                  <button
                     onClick={() => {
                        close();
                        show(entry);
                     }}
                  >
                     <strong>{entry.title}</strong>
                     {entry.detail && <p>{entry.detail}</p>}
                  </button>
                  <time>{entry.condition ? "Ongoing" : age(entry.createdAt)}</time>
                  <IconButton label={`Dismiss: ${entry.title}`} onClick={() => dismiss(entry.id)}>
                     <X size={12} />
                  </IconButton>
               </div>
            ))}
         </div>
         <footer>
            <span>
               {entries.length} {entries.length === 1 ? "notification" : "notifications"}
            </span>
            <button
               onClick={() => {
                  close();
                  sweepOut(clearAll);
               }}
            >
               Clear all
            </button>
         </footer>
      </>
   );
}
