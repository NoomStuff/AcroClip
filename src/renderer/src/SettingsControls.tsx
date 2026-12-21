import { useEffect, useId, useRef, useState } from "react";
import { FieldDescription } from "./field-accessibility";
import type { MouseEvent, ReactNode } from "react";
import { FileText, Keyboard, Power } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Select, Toggle as Switch } from "./ui";
import { filenameFields, filenameTemplateError, filenameTemplateWarning } from "../../shared/filename";
import type { Preferences } from "../../shared/types";
import { timeAgo } from "./format";
import { WarningIcon } from "./WarningIcon";

export function Lock({ locked, children }: { locked: boolean; children: ReactNode }) {
   return (
      <fieldset className="settings-lock" disabled={locked}>
         {children}
      </fieldset>
   );
}

export function Field({
   label,
   detail,
   children,
   icon,
   className = "",
   disabled = false,
}: {
   label: string;
   detail?: ReactNode;
   children: ReactNode;
   icon?: LucideIcon;
   className?: string;
   disabled?: boolean;
}) {
   const Icon = icon ?? Keyboard;
   const labelId = useId();
   const detailId = useId();
   const reopening = useRef(false);
   const target = (row: HTMLElement) => {
      if (row.querySelector("[data-row-ignore]")) return null;
      const element = row.querySelector<HTMLElement>("[data-row-target]");
      return element && !element.matches(":disabled") ? element : null;
   };
   const activate = (event: MouseEvent<HTMLDivElement>) => {
      const element = target(event.currentTarget);
      if (!element || reopening.current || (event.target as Element).closest(".field-control")) return;
      element.focus({ preventScroll: true });
      if (element instanceof HTMLInputElement) element.select();
      else element.click();
   };
   return (
      <FieldDescription.Provider value={detail ? detailId : undefined}>
         <div
            className={`settings-row settings-surface field ${className}`}
            role="group"
            aria-labelledby={labelId}
            onPointerDown={(event) => {
               // A dropdown closes on this press. The click must not open it again.
               reopening.current = target(event.currentTarget)?.getAttribute("aria-expanded") === "true";
            }}
            onClick={activate}
         >
            <Icon className="settings-row-icon" size={21} aria-hidden="true" />
            <div className="settings-row-copy">
               <span className="field-label" id={labelId}>
                  {label}
               </span>
               {detail && (
                  <p className="field-detail" id={detailId}>
                     {detail}
                  </p>
               )}
            </div>
            <div className="field-control">
               <Lock locked={disabled}>{children}</Lock>
            </div>
         </div>
      </FieldDescription.Provider>
   );
}

export function Toggle({
   label,
   detail,
   checked,
   onChange,
   icon: Icon = Power,
   disabled = false,
}: {
   label: string;
   detail?: string;
   checked: boolean;
   onChange: (value: boolean) => void;
   icon?: LucideIcon;
   disabled?: boolean;
}) {
   return (
      <div className="settings-row settings-surface settings-toggle">
         <Icon className="settings-row-icon" size={21} aria-hidden="true" />
         <Switch label={label} {...(detail ? { detail } : {})} checked={checked} disabled={disabled} onChange={onChange} />
      </div>
   );
}

export function LastChecked({ timestamp }: { timestamp: number }) {
   const [now, setNow] = useState(Date.now);
   useEffect(() => {
      const timer = window.setInterval(() => setNow(Date.now()), 30_000);
      return () => window.clearInterval(timer);
   }, []);
   return <>Last checked {timeAgo(timestamp, now)}</>;
}

export function FilenameEditor({
   value,
   preset,
   example,
   onChange,
   onPreset,
}: {
   value: string;
   example: string | null;
   preset: Preferences["filenamePreset"];
   onChange: (value: string) => void;
   onPreset: (value: Preferences["filenamePreset"]) => void;
}) {
   const input = useRef<HTMLInputElement>(null);
   const error = filenameTemplateError(value);
   const warning = filenameTemplateWarning(value);
   const message = error || warning;
   useEffect(() => {
      if (input.current && document.activeElement !== input.current && input.current.value !== value) input.current.value = value;
   }, [value]);
   const insert = (token: string) => {
      const element = input.current;
      if (!element) return;
      element.focus();
      const start = element.selectionStart ?? element.value.length;
      const end = element.selectionEnd ?? start;
      if (!document.execCommand("insertText", false, token)) {
         element.setRangeText(token, start, end, "end");
         onChange(element.value);
      }
   };
   return (
      <fieldset className="settings-surface filename-editor">
         <header>
            <FileText className="settings-row-icon" size={21} aria-hidden="true" />
            <label htmlFor="filename-pattern">File name</label>
            <Select label="Filename preset" value={preset} onChange={(next) => onPreset(next as Preferences["filenamePreset"])}>
               <option value="source-date">App + date</option>
               <option value="date-source">Date + app</option>
               <option value="replay">Replay + date</option>
               <option value="compact">Compact</option>
               <option value="custom">Custom</option>
            </Select>
         </header>
         <div className="filename-pattern" data-invalid={!!error || undefined}>
            <input
               id="filename-pattern"
               aria-invalid={!!error || undefined}
               aria-describedby={message ? "filename-pattern-message" : undefined}
               aria-label="Name pattern"
               ref={input}
               defaultValue={value}
               onInput={(event) => onChange(event.currentTarget.value)}
               onBlur={(event) => {
                  const trimmed = event.currentTarget.value.trim();
                  if (trimmed !== event.currentTarget.value) onChange(trimmed);
               }}
               maxLength={160}
               spellCheck={false}
            />
            <WarningIcon message={message} error={!!error} id="filename-pattern-message" />
         </div>
         <div className="filename-tokens">
            {filenameFields.map((item) => (
               <button key={item.token} data-tooltip={item.token} onMouseDown={(event) => event.preventDefault()} onClick={() => insert(item.token)}>
                  {item.name}
               </button>
            ))}
         </div>
         {example && (
            <div className="filename-preview">
               Example
               <output htmlFor="filename-pattern">{example}</output>
            </div>
         )}
      </fieldset>
   );
}
