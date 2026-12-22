import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { ArrowLeft, Check, ChevronDown, Copy, CopyPlus, FileWarning, FolderOpen, LoaderCircle, Save, Scissors, Share2, X } from "lucide-react";
import type { Category, Clip, Job, SavingClip, Shareable } from "../../shared/types";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { categoryStyle } from "./category-color";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { DropdownSelect } from "./DropdownSelect";
import { formatSize, formatTime } from "./format";
import { PaneDivider } from "./layout";
import type { usePaneSize } from "./layout";
import { Popover } from "./Popover";
import { TagArrival, useNewTags } from "./tag-arrival";
import { Button, Empty, IconButton, NumberInput, Select } from "./ui";

const savingDate = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Stands in for the player while a clip it was opened for is still saving. */
export function ViewerSaving({
   layout,
   sidebar,
   saving,
   openLibrary,
}: {
   layout: RefObject<HTMLDivElement | null>;
   sidebar: ReturnType<typeof usePaneSize>;
   saving: { saving: SavingClip; lost: boolean };
   openLibrary: () => void;
}) {
   return (
      <div className="viewer-page viewer-saving" ref={layout}>
         <aside className="viewer-sidebar" style={{ width: sidebar.size }} aria-busy={!saving.lost}>
            <div className="viewer-sidebar-scroll">
               <header className="viewer-title">
                  <h1>{saving.saving.name || "New clip"}</h1>
                  <div className="viewer-metadata">
                     {saving.saving.icon && <ApplicationIcon src={saving.saving.icon} size={14} />}
                     <time dateTime={new Date(saving.saving.requestedAt).toISOString()}>{savingDate(saving.saving.requestedAt)}</time>
                  </div>
               </header>
               {!saving.lost && (
                  <dl className="version-info" aria-hidden="true">
                     {["File size", "Resolution", "Duration", "Audio tracks"].map((label) => (
                        <div key={label}>
                           <dt>{label}</dt>
                           <dd className="skeleton" />
                        </div>
                     ))}
                  </dl>
               )}
            </div>
         </aside>
         <PaneDivider label="Player sidebar width" pane={sidebar} />
         <div className="viewer-main">
            <div className="video-stage">
               {saving.saving.thumbnail && !saving.lost && <img className="viewer-saving-picture" src={saving.saving.thumbnail} alt="" />}
               {saving.lost ? (
                  <Empty
                     icon={<FileWarning size={36} />}
                     title="This clip didn't save"
                     detail="The notification says why. Anything still in replay memory can be saved again."
                  >
                     <Button onClick={openLibrary}>
                        <ArrowLeft size={16} />
                        Back to library
                     </Button>
                  </Empty>
               ) : (
                  <div className="viewer-saving-status" role="status">
                     <LoaderCircle size={28} className="spin" aria-hidden="true" />
                     <span>Saving your clip</span>
                     <small>It plays here as soon as it's ready.</small>
                  </div>
               )}
            </div>
            <div className="viewer-saving-controls" aria-hidden="true">
               <span className="skeleton" />
            </div>
         </div>
      </div>
   );
}

/** The clip's name, edited in place. Enter or leaving the field saves it, Escape keeps the old name. */
export function ViewerName({ name, disabled, rename }: { name: string; disabled: boolean; rename: (name: string) => Promise<boolean> }) {
   const [draft, setDraft] = useState<string | null>(null);
   const field = useRef<HTMLTextAreaElement>(null);
   const editing = draft !== null;
   const edit = useCallback(() => !disabled && setDraft(name), [disabled, name]);
   useEffect(() => {
      if (editing) field.current?.select();
   }, [editing]);
   useEffect(() => {
      const command = (event: Event) => (event as CustomEvent<string>).detail === "renameClip" && edit();
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, [edit]);
   if (!editing)
      return (
         <h1>
            {/* A click with no detail is Enter or Space. */}
            <button
               className="viewer-name"
               data-tooltip="Double-click to rename"
               disabled={disabled}
               onClick={(event) => event.detail === 0 && edit()}
               onDoubleClick={edit}
            >
               {name}
            </button>
         </h1>
      );
   const save = () => {
      const next = draft.trim();
      if (next && next !== name) void rename(next).finally(() => setDraft(null));
      else setDraft(null);
   };
   return (
      <textarea
         ref={field}
         className="viewer-name"
         aria-label="Clip name"
         rows={1}
         maxLength={150}
         autoFocus
         value={draft}
         onChange={(event) => setDraft(event.target.value.replaceAll("\n", ""))}
         onBlur={save}
         onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Enter") save();
            else setDraft(null);
         }}
      />
   );
}

/** The shown file's details and the clip's tags. */
export function ViewerFileInfo({
   clip,
   version,
   shareable,
   categories,
   chooseShareable,
}: {
   clip: Clip;
   version: "original" | "shareable";
   shareable: Shareable | undefined;
   categories: Category[];
   chooseShareable: (id: string) => void;
}) {
   return (
      <>
         {version === "original" ? (
            <dl className="version-info">
               <div>
                  <dt>File size</dt>
                  <dd>{clip.availability && !clip.size ? "Checking" : formatSize(clip.size)}</dd>
               </div>
               <div>
                  <dt>Resolution</dt>
                  <dd>
                     {clip.width} × {clip.height}
                  </dd>
               </div>
               <div>
                  <dt>Duration</dt>
                  <dd>{clip.availability && !clip.duration ? "Checking" : formatTime(clip.duration)}</dd>
               </div>
               <div>
                  <dt>Audio tracks</dt>
                  <dd>{clip.availability && !clip.tracks.length ? "Checking" : clip.tracks.length || "None"}</dd>
               </div>
               {clip.mergedFrom && (
                  <div>
                     <dt>Extended from</dt>
                     <dd>{clip.mergedFrom} saves</dd>
                  </div>
               )}
            </dl>
         ) : shareable ? (
            <>
               {clip.shareables.length > 1 && (
                  <Select label="Choose shareable" value={shareable.id} onChange={chooseShareable}>
                     {clip.shareables.map((item, index) => (
                        <option key={item.id} value={item.id}>
                           Shareable {index + 1} · {formatSize(item.size)}
                        </option>
                     ))}
                  </Select>
               )}
               <dl className="version-info">
                  <div>
                     <dt>File size</dt>
                     <dd>{formatSize(shareable.size)}</dd>
                  </div>
                  <div>
                     <dt>Size target</dt>
                     <dd>{shareable.targetMB} MB</dd>
                  </div>
               </dl>
            </>
         ) : (
            <p className="field-detail">No shareables.</p>
         )}
         <ViewerTags key={clip.id} tags={categories.filter((category) => clip.categories.includes(category.id))} />
      </>
   );
}

/** Reveal, copy, trim and create-shareable buttons under the clip's details. */
export function ViewerFileActions({
   clip,
   version,
   path,
   run,
   copyShown,
   trimAvailable,
   startTrim,
   job,
   targetAllowed,
   defaultTarget,
   target,
   override,
   setTarget,
   setOverride,
   create,
}: {
   clip: Clip;
   version: "original" | "shareable";
   path: string | undefined;
   run: Run;
   copyShown: (notify: boolean) => Promise<boolean>;
   trimAvailable: boolean;
   startTrim: () => void;
   job: Job | undefined;
   targetAllowed: boolean;
   defaultTarget: number;
   target: number;
   override: boolean;
   setTarget: (value: number) => void;
   setOverride: (value: boolean) => void;
   create: () => void;
}) {
   const createRow = useRef<HTMLDivElement>(null);
   return (
      <>
         <div className="reveal-row">
            <ConfirmButton
               label={version === "shareable" ? "Show shareable in folder" : "Show clip in folder"}
               icon={<FolderOpen size={16} />}
               disabled={!path}
               action={() => (path ? run(() => api.reveal(path)) : Promise.resolve(false))}
            />
            <ConfirmButton
               label={version === "shareable" ? "Copy shareable" : "Copy clip"}
               icon={<Copy size={16} />}
               disabled={!path}
               action={() => copyShown(false)}
            />
         </div>
         <div className="reveal-row">
            <Button className="wide" onClick={startTrim} disabled={!trimAvailable}>
               <Scissors size={16} />
               Trim clip
            </Button>
         </div>
         <div className="viewer-create-row" ref={createRow}>
            <div className="viewer-create-main">
               <Button
                  className="primary wide"
                  onClick={create}
                  disabled={!!clip.originalMissing || !targetAllowed}
                  data-tooltip={!targetAllowed ? "Choose a size target no larger than the clip" : undefined}
                  busy={!!job}
                  busyIndicator="content"
                  {...(job ? { progress: job.progress } : {})}
                  aria-label={
                     job
                        ? `${job.state === "queued" ? "Waiting to create shareable" : "Creating shareable"}, ${Math.round(job.progress * 100)} percent`
                        : undefined
                  }
               >
                  {job ? (
                     <>
                        <LoaderCircle size={17} className="spin" />
                        <span role="status">{Math.round(job.progress * 100)}%</span>
                     </>
                  ) : (
                     <>
                        <Share2 size={17} />
                        Create shareable
                        {override && <span className="viewer-create-size">({target} MB)</span>}
                     </>
                  )}
               </Button>
               {job && (
                  <IconButton className="viewer-cancel-export" label="Cancel shareable" onClick={() => void run(() => api.cancelJob(job.id))}>
                     <X size={15} />
                  </IconButton>
               )}
            </div>
            <ShareSizePicker
               defaultTarget={defaultTarget}
               target={target}
               override={override}
               disabled={!!clip.originalMissing || !!job}
               onOverride={setOverride}
               onTarget={setTarget}
               anchor={createRow}
            />
         </div>
      </>
   );
}

function ShareSizePicker({
   defaultTarget,
   target,
   override,
   disabled,
   onOverride,
   onTarget,
   anchor,
}: {
   defaultTarget: number;
   target: number;
   override: boolean;
   disabled: boolean;
   onOverride: (value: boolean) => void;
   onTarget: (value: number) => void;
   anchor: RefObject<HTMLDivElement | null>;
}) {
   const [custom, setCustom] = useState(false);
   const [editing, setEditing] = useState(false);
   const [draft, setDraft] = useState("");
   const trigger = useRef<HTMLButtonElement>(null);
   const input = useRef<HTMLInputElement>(null);
   const popover = useRef<HTMLDivElement>(null);
   const valid = draft.trim() !== "" && Number.isInteger(Number(draft)) && Number(draft) >= 1 && Number(draft) <= 2000;
   const commit = () => {
      if (!valid) return false;
      onTarget(Number(draft));
      onOverride(true);
      setCustom(true);
      return true;
   };
   const close = () => {
      setEditing(false);
      trigger.current?.focus();
   };
   useEffect(() => {
      if (!editing) return;
      input.current?.focus();
      input.current?.select();
   }, [editing]);
   return (
      <div
         className="viewer-size-picker"
         onPointerDown={(event) => {
            if (event.target instanceof Element && event.target.closest(".select-trigger")) setEditing(false);
         }}
         onBlur={(event) => {
            // The popover is portaled, so focus moving into it is not leaving the picker.
            if (editing && !event.currentTarget.contains(event.relatedTarget) && !popover.current?.contains(event.relatedTarget as Node | null)) {
               commit();
               setEditing(false);
            }
         }}
         onKeyDown={(event) => {
            if (!editing || !["Escape", "Enter"].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Escape" || commit()) close();
         }}
      >
         <DropdownSelect
            triggerRef={trigger}
            label={`Shareable size: ${override ? target : defaultTarget} MB${override ? "" : " (default)"}`}
            disabled={disabled}
            iconOnly
            placement="up"
            triggerContent={<ChevronDown size={16} />}
            value={custom && override ? "custom" : String(override ? target : defaultTarget)}
            options={[
               ...Array.from(new Set([10, 20, 50, 100, defaultTarget]))
                  .sort((a, b) => a - b)
                  .map((size) => ({ value: String(size), label: `${size} MB${size === defaultTarget ? " (default)" : ""}` })),
               { value: "custom", label: "Custom" },
            ]}
            onChange={(value) => {
               if (value === "custom") {
                  setDraft(String(override ? target : defaultTarget));
                  setEditing(true);
               } else {
                  setCustom(false);
                  setEditing(false);
                  onOverride(Number(value) !== defaultTarget);
                  onTarget(Number(value));
               }
            }}
         />
         <Popover
            open={editing}
            anchor={anchor}
            onClose={() => setEditing(false)}
            label="Custom shareable size"
            panelRef={popover}
            className="viewer-size-popover"
         >
            <label className="popover-title" htmlFor="viewer-custom-size">
               Custom size
            </label>
            <NumberInput
               inputRef={input}
               id="viewer-custom-size"
               min={1}
               max={2000}
               step={1}
               value={draft.trim() === "" ? NaN : Number(draft)}
               unit="MB"
               aria-label="Shareable size target in MB"
               aria-describedby="viewer-size-range"
               aria-invalid={!valid}
               onValueChange={(next) => setDraft(Number.isNaN(next) ? "" : String(next))}
            />
            <p id="viewer-size-range" hidden={valid} className="popover-note" data-tone="error">
               Enter a whole number, 1 to 2000 MB.
            </p>
         </Popover>
      </div>
   );
}

export function TrimActions({
   trimmed,
   mode,
   onMode,
   job,
   saving,
   onSave,
   onCancel,
   onCancelJob,
}: {
   trimmed: boolean;
   mode: "copy" | "replace";
   onMode: (mode: "copy" | "replace") => void;
   job: Job | undefined;
   /** Asked for, before the job is listed. */
   saving: boolean;
   onSave: () => void;
   onCancel: () => void;
   onCancelJob: (id: string) => void;
}) {
   const percent = job ? Math.round(job.progress * 100) : 0;
   return (
      <>
         <div className="reveal-row">
            <Button className="wide" onClick={onCancel} disabled={!!job}>
               <X size={16} />
               Cancel trim
            </Button>
         </div>
         <div className="viewer-create-row">
            <div className="viewer-create-main">
               <Button
                  className="primary wide"
                  onClick={onSave}
                  disabled={!trimmed}
                  busy={!!job || saving}
                  busyIndicator="content"
                  {...(job ? { progress: job.progress } : {})}
                  aria-label={job ? `${job.state === "queued" ? "Waiting to trim" : "Trimming"}, ${percent} percent` : undefined}
               >
                  {job || saving ? (
                     <>
                        <LoaderCircle size={17} className="spin" />
                        <span role="status">{percent}%</span>
                     </>
                  ) : mode === "copy" ? (
                     <>
                        <CopyPlus size={17} />
                        Save as copy
                     </>
                  ) : (
                     <>
                        <Save size={17} />
                        Save
                     </>
                  )}
               </Button>
               {job && (
                  <IconButton className="viewer-cancel-export" label="Cancel trim" onClick={() => onCancelJob(job.id)}>
                     <X size={15} />
                  </IconButton>
               )}
            </div>
            <div className="viewer-size-picker">
               <DropdownSelect
                  label={mode === "copy" ? "Save options: Save as copy" : "Save options: Save"}
                  disabled={!!job}
                  iconOnly
                  placement="up"
                  triggerContent={<ChevronDown size={16} />}
                  value={mode}
                  options={[
                     { value: "replace", label: "Save" },
                     { value: "copy", label: "Save as copy" },
                  ]}
                  onChange={(value) => onMode(value === "replace" ? "replace" : "copy")}
               />
            </div>
         </div>
      </>
   );
}

function ConfirmButton({ label, icon, disabled, action }: { label: string; icon: ReactNode; disabled: boolean; action: () => Promise<boolean> }) {
   const [phase, setPhase] = useState<"rest" | "working" | "done" | "back">("rest");
   const timer = useRef<number | undefined>(undefined);
   const pending = useRef(false);
   useEffect(() => () => window.clearTimeout(timer.current), []);
   return (
      <Button
         className="wide"
         aria-label={label}
         aria-busy={phase === "working" || undefined}
         data-tooltip={label}
         disabled={disabled}
         onClick={() => {
            if (pending.current) return;
            pending.current = true;
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setPhase("working"), 150);
            void action().then((done) => {
               pending.current = false;
               window.clearTimeout(timer.current);
               if (!done) {
                  setPhase((current) => (current === "working" ? "back" : current));
                  return;
               }
               setPhase("done");
               timer.current = window.setTimeout(() => setPhase("back"), 1100);
            });
         }}
      >
         <span key={phase} className="confirm-icon" data-bounce={phase === "rest" || phase === "working" ? undefined : true} aria-hidden="true">
            {phase === "done" ? <Check size={16} /> : phase === "working" ? <LoaderCircle size={16} className="spin" /> : icon}
         </span>
      </Button>
   );
}

function ViewerTags({ tags }: { tags: Category[] }) {
   const fresh = useNewTags(tags.map((category) => category.id));
   if (!tags.length) return null;
   return (
      <div className="viewer-categories" aria-label="Tags">
         {tags.map((category) => (
            <TagArrival key={category.id} className="viewer-category" style={categoryStyle(category.color)} fresh={fresh.has(category.id)}>
               <CategoryMark category={category} size={13} />
               <span className="truncate">{category.name}</span>
            </TagArrival>
         ))}
      </div>
   );
}
