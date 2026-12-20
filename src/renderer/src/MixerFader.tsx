import { useEffect, useRef, useState } from "react";
import { useSliderMotion } from "./useSliderMotion";
import { faderGain, faderPosition, gainText, parseGain, stepGain } from "./audio-meter";
import { useHandleReset } from "./slider-handle";
import { readoutKick, useValueKick } from "./value-kick";
export function MixerFader({
   value,
   muted,
   label,
   disabled,
   onPreview,
   onCommit,
   onBoost,
}: {
   value: number;
   muted: boolean;
   label: string;
   disabled: boolean;
   // Runs the volume on the recorder while a gesture moves it; onCommit saves it once the gesture ends.
   onPreview: (value: number) => void;
   onCommit: (value: number, restore: number) => void | Promise<void>;
   // A typed value above 0 dB, which the volume can't reach; this saves the volume at 0 dB along with the boost.
   onBoost: (db: number) => void | Promise<void>;
}) {
   const [display, setDisplay] = useState(muted ? 0 : value),
      [draft, setDraft] = useState<string | null>(null);
   const motion = useSliderMotion<HTMLDivElement>(faderPosition(display) * 100);
   const revision = useRef(0);
   const gestureVolume = useRef<number | null>(null);
   const latest = useRef(muted ? 0 : value),
      callback = useRef(onCommit),
      boost = useRef(onBoost),
      idle = useRef<number | undefined>(undefined),
      changing = useRef(false);
   callback.current = onCommit;
   boost.current = onBoost;
   useEffect(() => {
      if (!changing.current) {
         latest.current = muted ? 0 : value;
         setDisplay(muted ? 0 : value);
      }
   }, [value, muted]);
   const dragging = useRef(false);
   useEffect(() => () => window.clearTimeout(idle.current), []);
   const settle = (save: () => void | Promise<void>) => {
      window.clearTimeout(idle.current);
      const committed = revision.current;
      changing.current = true;
      void Promise.resolve(save())
         .finally(() => {
            if (committed === revision.current && !dragging.current) changing.current = false;
         })
         .catch(() => undefined);
   };
   const commit = (next: number) => settle(() => callback.current(next, gestureVolume.current ?? value));
   const change = (next: number) => {
      revision.current += 1;
      latest.current = next;
      setDisplay(next);
      changing.current = true;
      onPreview(next);
      // Assistive tech sets the value without pointer or key events, so a change outside a drag saves once it settles.
      window.clearTimeout(idle.current);
      if (!dragging.current) idle.current = window.setTimeout(() => commit(latest.current), 400);
   };
   const reset = () => {
      change(1);
      commit(1);
   };
   const handleReset = useHandleReset(".mixer-fader-thumb", reset);
   const readout = useRef<HTMLSpanElement>(null);
   useValueKick(display, readout, readoutKick, () => draft !== null, 1);
   const accept = () => {
      if (draft !== null) {
         const typed = Number(draft);
         const gain = parseGain(draft);
         if (draft.trim() && Number.isFinite(typed) && typed > 0) {
            change(1);
            settle(() => boost.current(typed));
         } else if (gain !== null) {
            change(gain);
            commit(gain);
         }
         setDraft(null);
      }
   };
   return (
      <div className="mixer-fader" ref={motion}>
         <span className="mixer-fader-control">
            <input
               className="mixer-fader-range"
               type="range"
               aria-label={label}
               aria-valuetext={display <= 0 ? "Silence" : `${gainText(display)} dB`}
               min={0}
               max={1}
               step={0.01}
               value={faderPosition(display)}
               disabled={disabled}
               onChange={(event) => change(faderGain(Number(event.target.value)))}
               onPointerDown={() => {
                  gestureVolume.current = value;
                  dragging.current = true;
               }}
               onPointerUp={() => {
                  dragging.current = false;
                  commit(latest.current);
                  gestureVolume.current = null;
               }}
               onPointerCancel={() => {
                  dragging.current = false;
                  commit(latest.current);
                  gestureVolume.current = null;
               }}
               onKeyUp={() => {
                  commit(latest.current);
                  gestureVolume.current = null;
               }}
               onBlur={() => {
                  dragging.current = false;
                  if (changing.current) commit(latest.current);
                  gestureVolume.current = null;
               }}
               onMouseDown={handleReset.onMouseDown}
               onDoubleClick={handleReset.onDoubleClick}
               onKeyDown={(event) => {
                  gestureVolume.current ??= value;
                  if (event.key === "Delete") {
                     event.preventDefault();
                     reset();
                  }
               }}
            />
            <span className="mixer-fader-track" aria-hidden="true">
               <span className="mixer-fader-fill" />
               <span className="mixer-fader-thumb" />
            </span>
         </span>
         <span className="mixer-gain-value">
            <span className="mixer-gain-content" ref={readout}>
               <input
                  type="text"
                  inputMode="decimal"
                  aria-label={`${label} in decibels`}
                  value={draft ?? gainText(display)}
                  disabled={disabled}
                  onFocus={() => setDraft(gainText(display))}
                  onChange={(event) => setDraft(event.target.value)}
                  onBlur={accept}
                  onKeyDown={(event) => {
                     if (event.key === "Enter") {
                        event.preventDefault();
                        accept();
                     } else if (event.key === "Escape") {
                        setDraft(null);
                        event.preventDefault();
                     } else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
                        event.preventDefault();
                        setDraft(null);
                        const next = stepGain(latest.current, event.key === "ArrowUp" ? 1 : -1);
                        change(next);
                        commit(next);
                     }
                  }}
               />
               {(draft !== null || display > 0) && <span aria-hidden="true">dB</span>}
            </span>
         </span>
      </div>
   );
}
