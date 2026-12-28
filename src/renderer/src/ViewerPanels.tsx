import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { ArrowLeft, Check, ChevronDown, Copy, CopyPlus, FileWarning, FolderOpen, LoaderCircle, Plus, Save, Scissors, Share2, X } from "lucide-react";
import type { Category, Clip, Job, SavingClip, Shareable } from "../../shared/types";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { TagChoices } from "./ClipActions";
import { categoryStyle } from "./category-color";
import { clipFiles, copyLabel, readyToSend } from "./clip-files";
import type { ClipFile } from "./clip-files";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { DropdownSelect } from "./DropdownSelect";
import { formatSize } from "./format";
import { PaneDivider } from "./layout";
import { Menu } from "./Menu";
import { MotionFlow } from "./MotionFlow";
import type { usePaneSize } from "./layout";
import { Popover } from "./Popover";
import { Button, Empty, IconButton, NumberInput } from "./ui";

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

/** Whatever the user writes about the clip, in the space under its details. Leaving the field saves it. */
export function ViewerNotes({ notes, save }: { notes: string; save: (notes: string) => Promise<boolean> }) {
   const [draft, setDraft] = useState<string | null>(null);
   const field = useRef<HTMLTextAreaElement>(null);
   const store = () => {
      if (draft === null) return;
      // A draft that didn't save stays, and so does anything typed since.
      const settle = (saved: boolean) => saved && setDraft((current) => (current === draft ? null : current));
      if (draft.trimEnd() === notes) settle(true);
      else void save(draft).then(settle);
   };
   const leave = useRef(store);
   useEffect(() => {
      leave.current = store;
   });
   useEffect(() => () => leave.current(), []);
   return (
      <div
         className="viewer-notes"
         onMouseDown={(event) => {
            const input = field.current;
            if (event.button !== 0 || !input || event.target === input || document.activeElement === input) return;
            event.preventDefault();
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
         }}
      >
         <textarea
            ref={field}
            aria-label="Notes"
            placeholder="Add a note"
            rows={1}
            maxLength={10_000}
            value={draft ?? notes}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={store}
            onKeyDown={(event) => {
               if (event.key !== "Escape") return;
               event.preventDefault();
               event.stopPropagation();
               event.currentTarget.blur();
            }}
         />
      </div>
   );
}

/** Says a shareable plays instead of the clip, and leads back. */
export function ViewerPreview({ clip, shareable, back }: { clip: Clip; shareable: Shareable | undefined; back: () => void }) {
   const file = shareable && clipFiles(clip).shareables[clip.shareables.indexOf(shareable)];
   // Still readable while it folds away.
   const last = useRef(file);
   if (file) last.current = file;
   const shown = file ?? last.current;
   return (
      <div className="fold viewer-preview" data-open={!!file || undefined} inert={!file} aria-hidden={!file}>
         <div>
            <p role="status">
               {shown && (
                  <span>
                     <span className="truncate">{shown.name}</span>
                     <small>{formatSize(shown.size)}</small>
                  </span>
               )}
               <Button onClick={back}>Back to clip</Button>
            </p>
         </div>
      </div>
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
   sendable,
   defaultTarget,
   target,
   override,
   setTarget,
   setOverride,
   share,
}: {
   clip: Clip;
   version: "original" | "shareable";
   path: string | undefined;
   run: Run;
   copyShown: (notify: boolean) => Promise<boolean>;
   trimAvailable: boolean;
   startTrim: () => void;
   job: Job | undefined;
   /** A file that fits the size limit already, which the button copies instead of creating one. */
   sendable: ClipFile | undefined;
   defaultTarget: number;
   target: number;
   override: boolean;
   setTarget: (value: number) => void;
   setOverride: (value: boolean) => void;
   share: () => void;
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
                  onClick={share}
                  disabled={!sendable && !!clip.originalMissing}
                  data-tooltip={!job && sendable?.path === clip.path ? `The clip is already under ${override ? target : defaultTarget} MB` : undefined}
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
                        {sendable ? <Copy size={16} /> : <Share2 size={17} />}
                        {sendable ? copyLabel(clip, sendable) : "Create shareable"}
                        {override && sendable?.path !== clip.path && <span className="viewer-create-size">({target} MB)</span>}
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
               clip={clip}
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

const presetSizes = [10, 20, 50, 100];

/** Sizes to create, with a way to copy in place of each one that's made already or that the clip fits as it is. */
function sizeOptions(clip: Clip, defaultTarget: number) {
   const sizes = [
      ...new Set([...presetSizes, defaultTarget, ...clip.shareables.filter((shareable) => !shareable.part).map((shareable) => shareable.targetMB)]),
   ].sort((a, b) => a - b);
   const fits = sizes.filter((size) => readyToSend(clip, size)?.path === clip.path);
   return {
      // Larger sizes than the clip have nothing to offer, unless that's the size to share at.
      fits: fits.includes(defaultTarget),
      options: [
         ...sizes
            .filter((size) => !fits.includes(size))
            .map((size) => ({
               value: String(size),
               label: readyToSend(clip, size) ? `Copy shareable (${size} MB)` : `${size} MB${size === defaultTarget ? " (default)" : ""}`,
            })),
         ...(fits.includes(defaultTarget) ? [{ value: "fits", label: `Copy clip (${formatSize(clip.size)})` }] : []),
      ],
   };
}

function ShareSizePicker({
   clip,
   defaultTarget,
   target,
   override,
   disabled,
   onOverride,
   onTarget,
   anchor,
}: {
   clip: Clip;
   defaultTarget: number;
   target: number;
   override: boolean;
   disabled: boolean;
   onOverride: (value: boolean) => void;
   onTarget: (value: number) => void;
   anchor: RefObject<HTMLDivElement | null>;
}) {
   const { options, fits } = sizeOptions(clip, defaultTarget);
   const size = override ? target : defaultTarget;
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
            menuWidth={228}
            value={
               fits && readyToSend(clip, size)?.path === clip.path ? "fits" : options.some((option) => option.value === String(size)) ? String(size) : "custom"
            }
            options={[...options, { value: "custom", label: "Custom" }]}
            onChange={(value) => {
               if (value === "custom") {
                  setDraft(String(override ? target : defaultTarget));
                  setEditing(true);
               } else {
                  const next = value === "fits" ? defaultTarget : Number(value);
                  setEditing(false);
                  onOverride(next !== defaultTarget);
                  onTarget(next);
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

export type TrimMode = "copy" | "replace" | "share";

export function TrimActions({
   trimmed,
   sources,
   shareSize,
   mode,
   onMode,
   job,
   saving,
   onSave,
   onCancel,
   onCancelJob,
}: {
   trimmed: boolean;
   sources: ReactNode;
   /** The size limit in MB when the chosen part can become a shareable. */
   shareSize: number | undefined;
   mode: TrimMode;
   onMode: (mode: TrimMode) => void;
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
         {sources}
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
                  ) : mode === "share" ? (
                     <>
                        <Share2 size={17} />
                        Save as shareable
                        <span className="viewer-create-size">{shareSize} MB</span>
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
                  label={`Save options: ${mode === "copy" ? "Save as copy" : mode === "share" ? "Save as shareable" : "Save"}`}
                  disabled={!!job}
                  iconOnly
                  placement="up"
                  triggerContent={<ChevronDown size={16} />}
                  value={mode}
                  options={[
                     { value: "replace", label: "Save" },
                     { value: "copy", label: "Save as copy" },
                     ...(shareSize === undefined ? [] : [{ value: "share", label: "Save as shareable" }]),
                  ]}
                  onChange={(value) => onMode(value === "replace" || value === "share" ? value : "copy")}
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

const addTag = { id: "add", adds: true } as const;

export function ViewerTags({ clip, categories, run, createTag }: { clip: Clip; categories: Category[]; run: Run; createTag: () => void }) {
   // The last tag can go while its menu is open, and the button has to stay for the menu to stay.
   const [choosing, setChoosing] = useState(false);
   const tags = categories.filter((category) => clip.categories.includes(category.id));
   return (
      <MotionFlow<Category | typeof addTag> items={tags.length || choosing ? [...tags, addTag] : []} label="Tags" className="viewer-categories">
         {(item) =>
            "adds" in item ? (
               <Menu label="Change tags" className="viewer-add-tag" trigger={<Plus size={13} />} onOpenChange={setChoosing}>
                  <TagChoices clip={clip} categories={categories} run={run} createTag={createTag} />
               </Menu>
            ) : (
               <span className="viewer-category" style={categoryStyle(item.color)}>
                  <CategoryMark category={item} size={13} />
                  <span className="truncate">{item.name}</span>
               </span>
            )
         }
      </MotionFlow>
   );
}
