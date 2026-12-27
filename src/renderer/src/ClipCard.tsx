import { Check, Clapperboard, Eye, LoaderCircle, MoreHorizontal, Play, Share2, X } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { capturedApplicationName } from "../../shared/application-label";
import { shareableTargetAllowed } from "../../shared/shareable-target";
import type { Category, Clip, Job, SavingClip } from "../../shared/types";
import { ApplicationIcon } from "./ApplicationIcon";
import { CategoryMark } from "./CategoryEditor";
import { defaultClipFile, readyToSend } from "./clip-files";
import { ClipActions } from "./ClipActions";
import type { Run } from "./desktop";
import { api, fileDragProps } from "./desktop";
import type { Ask } from "./Dialog";
import { formatSize, formatTime } from "./format";
import { TagArrival, useNewTags } from "./tag-arrival";
import type { ContextMenuRequest } from "./Menu";
import { IconButton } from "./ui";
import { Menu, MenuItem } from "./Menu";
import { useExitValue } from "./useExitValue";
import { useKeyframeScrub } from "./useKeyframeScrub";
import { useThumbnailImage } from "./useThumbnailImage";
import type { Arrival } from "./saving-clips";

function Duration({ duration, position }: { duration: number; position: number | null }) {
   const shown = useRef(position ?? 0);
   if (position !== null) shown.current = position;
   // Tabular digits keep the label steady while scrubbing; an exact width stops the total drifting.
   const text = useRef<HTMLSpanElement>(null);
   const [width, setWidth] = useState(0);
   useLayoutEffect(() => {
      const node = text.current;
      if (!node) return;
      const measure = () => setWidth(node.offsetWidth);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
   }, []);
   return (
      <span className="duration" data-scrubbing={position !== null || undefined} style={{ "--position-width": `${width}px` } as CSSProperties}>
         <span className="duration-position" aria-hidden={position === null || undefined}>
            <span ref={text}>
               {formatTime(shown.current)}
               <span className="duration-divider"> / </span>
            </span>
         </span>
         <span className="duration-total">{formatTime(duration)}</span>
      </span>
   );
}

const dragSurface = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>')}`;

export const ClipCard = memo(function ClipCard({
   clip,
   collectionRoot,
   ageText,
   job,
   applicationColor,
   appIcon,
   showSource,
   shareSizeMB,
   contextRequest,
   requestMenu,
   closeMenu,
   openClip,
   playClip,
   trimClip,
   categories,
   createTag,
   watchedAt,
   moveClip,
   run,
   ask,
   arriving,
   selecting,
   selected,
   select,
   selectionFiles,
   selectionMenu,
}: {
   clip: Clip;
   collectionRoot: string;
   ageText: string;
   job: Job | undefined;
   applicationColor: string | undefined;
   appIcon: string | undefined;
   showSource: boolean;
   shareSizeMB: number;
   contextRequest: ContextMenuRequest | undefined;
   requestMenu: (clipId: string, element: HTMLElement, left: number, top: number) => void;
   closeMenu: (clipId: string) => void;
   openClip: (clip: Clip) => void;
   playClip: (clip: Clip, at: number) => void;
   trimClip: (clip: Clip) => void;
   categories: Category[];
   createTag: (clipId: string) => void;
   watchedAt: number | undefined;
   moveClip: (id: string) => void;
   run: Run;
   ask: Ask;
   arriving: Arrival | undefined;
   /** A click picks the clip instead of opening it. */
   selecting: boolean;
   selected: boolean;
   select: (clipId: string, range: boolean) => void;
   selectionFiles: () => string[];
   /** Replaces the clip's own menu while it's part of a selection. */
   selectionMenu: ReactNode;
}) {
   const shareable = clip.shareables.at(-1);
   const tags = categories.filter((category) => clip.categories.includes(category.id));
   const tagNames = tags.map((category) => category.name).join(", ");
   const newTags = useNewTags(tags.map((category) => category.id));
   const dragPath = defaultClipFile(clip)?.path;
   const rest = watchedAt ?? null;
   const sourceName = capturedApplicationName(clip.source);
   const scrub = useKeyframeScrub(clip, clip.duration > 0 && !clip.originalMissing && !job, { eager: rest !== null });
   const thumbnail = useThumbnailImage(clip.thumbnail);
   const check = useExitValue(selecting ? (selected ? "on" : "off") : null, 180);
   const [landing] = useState(() => !!arriving && !arriving.landed);
   useEffect(() => {
      if (arriving) arriving.landed = true;
   }, [arriving]);
   const stand = landing ? arriving?.thumbnail : undefined;
   const card = useRef<HTMLElement>(null);
   const scrubbing = scrub.position !== null;
   const { setPosition } = scrub;
   useEffect(() => setPosition(rest), [rest, setPosition]);
   const shownTime =
      rest !== null && scrub.position === rest ? rest * clip.duration : scrub.frame === null ? null : (scrub.frame * clip.duration) / scrub.frames;
   const [menuTime, setMenuTime] = useState<number | null>(null);
   const restTime = rest !== null ? rest * clip.duration : null;
   useEffect(() => {
      if (!scrubbing) return;
      // Scrub ends on pointer leave, scroll-away, drag, window blur and click-through, since each would leave the timecode open.
      const stop = () => setPosition(rest);
      const moved = (event: PointerEvent) => {
         if (!(event.target instanceof Node && card.current?.contains(event.target))) stop();
      };
      window.addEventListener("pointermove", moved, true);
      window.addEventListener("scroll", stop, true);
      window.addEventListener("dragstart", stop, true);
      window.addEventListener("blur", stop);
      document.addEventListener("visibilitychange", stop);
      return () => {
         window.removeEventListener("pointermove", moved, true);
         window.removeEventListener("scroll", stop, true);
         window.removeEventListener("dragstart", stop, true);
         window.removeEventListener("blur", stop);
         document.removeEventListener("visibilitychange", stop);
      };
   }, [scrubbing, setPosition, rest]);
   return (
      <article
         ref={card}
         className="clip-card"
         data-layout-key={arriving?.layoutKey ?? clip.id}
         data-clip-id={clip.id}
         data-selected={selected || undefined}
         style={{ "--application-color": applicationColor } as CSSProperties}
         // Grid cards scrub from anywhere; list rows scrub only on the thumbnail, where the rest is text.
         onPointerMove={(event) => {
            const frame = event.currentTarget.querySelector(".clip-thumbnail")?.getBoundingClientRect();
            if (event.pointerType !== "mouse" || event.buttons || !frame) return;
            const row = !!event.currentTarget.closest('.clip-grid[data-view="list"]');
            const inside = event.clientY >= frame.top && event.clientY <= frame.bottom && event.clientX >= frame.left && event.clientX <= frame.right;
            scrub.setPosition(!row || inside ? Math.min(1, Math.max(0, (event.clientX - frame.left) / frame.width)) : rest);
         }}
         onPointerLeave={() => scrub.setPosition(rest)}
         onContextMenu={(event) => {
            event.preventDefault();
            setMenuTime(shownTime);
            requestMenu(clip.id, event.currentTarget, event.clientX, event.clientY);
         }}
         onKeyDown={(event) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            event.stopPropagation();
            const bounds = event.currentTarget.getBoundingClientRect();
            setMenuTime(restTime);
            requestMenu(clip.id, event.currentTarget, bounds.left + 20, bounds.top + 30);
         }}
      >
         <button
            className="clip-open"
            {...fileDragProps(
               dragPath,
               !clip.originalMissing && !job ? { id: clip.id, collection: collectionRoot } : undefined,
               selected ? selectionFiles : undefined
            )}
            onClick={(event) => {
               setPosition(rest);
               if (selecting || event.shiftKey || event.ctrlKey || event.metaKey) select(clip.id, event.shiftKey);
               else openClip(clip);
            }}
            aria-label={selecting ? `Select ${clip.name}` : `Open ${clip.name}`}
            aria-pressed={selecting ? selected : undefined}
         >
            <div
               className="clip-thumbnail"
               data-scrubbing={scrub.shown || undefined}
               data-resting={rest !== null || undefined}
               data-same-frame={scrub.same || undefined}
            >
               <canvas ref={scrub.canvas} className="clip-scrub" aria-hidden="true" />
               {stand && <img src={stand} alt="" data-ready="" className="arriving-thumbnail" />}
               {thumbnail.fallback && !stand && (
                  <div className="thumbnail-fallback" data-under={thumbnail.src ? true : undefined}>
                     <Clapperboard size={34} />
                  </div>
               )}
               {thumbnail.src && (
                  <img
                     src={thumbnail.src}
                     alt=""
                     decoding="async"
                     data-ready={thumbnail.ready || undefined}
                     onLoad={thumbnail.onLoad}
                     className={clip.height > clip.width ? "portrait-thumbnail" : undefined}
                  />
               )}
               {landing && (
                  <span className="viewed-overlay saving-overlay" data-landed="" aria-hidden="true">
                     <LoaderCircle size={22} className="spin" />
                     <span>Saving</span>
                  </span>
               )}
               {rest !== null && (
                  <span className="viewed-overlay">
                     <Eye size={26} aria-hidden="true" />
                     <span>Just viewed</span>
                  </span>
               )}
               {clip.duration > 0 && <Duration duration={clip.duration} position={shownTime} />}
               {clip.availability === "unreadable" && <span className="duration">Unreadable</span>}
               {shareable && (
                  <span className="copy-indicator" data-tooltip={`${clip.shareables.length} shareable${clip.shareables.length === 1 ? "" : "s"}`}>
                     <Share2 size={12} />
                  </span>
               )}
               {check.value && (
                  <span className="clip-check" data-checked={check.value === "on" || undefined} data-closing={check.closing || undefined} aria-hidden="true">
                     <Check size={14} strokeWidth={3} />
                  </span>
               )}
               {job && (
                  <div className="thumbnail-progress">
                     <span style={{ width: `${job.progress * 100}%` }} />
                  </div>
               )}
            </div>
            <div className="clip-card-info">
               <h3 data-tooltip={clip.name} data-tooltip-overflow="">
                  {clip.name}
               </h3>
               <p className={job ? "card-job" : undefined}>
                  {job ? (
                     <>
                        <LoaderCircle size={12} className="spin" />
                        <span className="truncate">{job.state === "queued" ? "Queued" : job.label}</span>
                        <span className="tabular">{Math.round(job.progress * 100)}%</span>
                     </>
                  ) : (
                     <>
                        {showSource && sourceName && (
                           <span className="clip-source-label">
                              {clip.applicationId && appIcon && <ApplicationIcon src={appIcon} size={14} />}
                              <span className="truncate">{sourceName}</span>
                           </span>
                        )}
                        <span className="clip-age">{ageText}</span>
                        <span className="clip-grid-size">{formatSize(clip.originalMissing ? (shareable?.size ?? clip.size) : clip.size)}</span>
                        {tags.length > 0 && (
                           <span className="clip-tags" data-tooltip={tagNames} aria-label={`Tags: ${tagNames}`}>
                              {tags.map((category) => (
                                 <TagArrival key={category.id} className="clip-tag" fresh={newTags.has(category.id)}>
                                    <CategoryMark category={category} size={13} />
                                 </TagArrival>
                              ))}
                           </span>
                        )}
                     </>
                  )}
               </p>
            </div>
            <span className="clip-file-facts">
               <span>{clip.duration > 0 ? formatTime(clip.duration) : ""}</span>
               <span>{formatSize(clip.originalMissing ? (shareable?.size ?? clip.size) : clip.size)}</span>
            </span>
            {/* Chromium can turn Shift-drag on a button into text selection.
                A stable image target also works before the thumbnail loads. */}
            <img className="clip-drag-surface" data-tooltip-through="" src={dragSurface} alt="" aria-hidden="true" draggable={!!dragPath} />
         </button>
         <div
            className="card-menu"
            // Scrubs on the way to the menu button are not a choice, and portal events from the open menu leave the moment alone.
            onPointerDownCapture={(event) => event.currentTarget.contains(event.target as Node) && setMenuTime(restTime)}
            onKeyDownCapture={(event) => event.currentTarget.contains(event.target as Node) && setMenuTime(restTime)}
         >
            <Menu
               label={`Actions for ${clip.name}`}
               trigger={<MoreHorizontal size={17} />}
               contextRequest={contextRequest}
               onContextClose={() => closeMenu(clip.id)}
            >
               {selected ? (
                  selectionMenu
               ) : (
                  <>
                     <MenuItem disabled={!!clip.originalMissing && !shareable} onClick={() => playClip(clip, menuTime ?? 0)}>
                        <Play size={15} />
                        {menuTime !== null && menuTime >= 1 ? `Play (${formatTime(menuTime)})` : "Play"}
                     </MenuItem>
                     <ClipActions
                        createTag={() => createTag(clip.id)}
                        clip={clip}
                        categories={categories}
                        busy={!!job}
                        creating={job?.kind === "shareable" && !job.automatic}
                        sendable={readyToSend(clip, shareSizeMB)}
                        canCreate={shareableTargetAllowed(clip.size, shareSizeMB)}
                        ask={ask}
                        run={run}
                        create={() => void run(() => api.createShareable(clip.id), { key: `shareable:${clip.id}` })}
                        trim={() => trimClip(clip)}
                        select={() => select(clip.id, false)}
                        move={() => moveClip(clip.id)}
                     />
                  </>
               )}
            </Menu>
         </div>
         {job && (
            <IconButton
               className="card-job-cancel"
               label={job.kind === "trim" ? "Cancel trim" : job.update ? "Cancel shareable trim" : "Cancel shareable"}
               onClick={() => void run(() => api.cancelJob(job.id))}
            >
               <X size={12} />
            </IconButton>
         )}
      </article>
   );
});

const titleWidths = [68, 52, 80, 60, 74, 56];
const detailWidths = [42, 50, 36, 46];

export function ClipPlaceholder({ index }: { index: number }) {
   return (
      <div className="clip-placeholder" aria-hidden="true">
         <span className="clip-thumbnail skeleton" />
         <span className="clip-card-info">
            {[titleWidths, detailWidths].map((widths, line) => (
               <span key={line}>
                  <span className="skeleton" style={{ "--placeholder-width": `${widths[index % widths.length]}%` } as CSSProperties} />
               </span>
            ))}
         </span>
         <span className="clip-file-facts">
            <span className="skeleton" />
            <span className="skeleton" />
         </span>
      </div>
   );
}

export function SavingCard({ saving, open }: { saving: SavingClip; open: (saving: SavingClip) => void }) {
   const name = capturedApplicationName(saving.name) ?? "New clip";
   return (
      <article className="clip-card saving-card" data-layout-key={`saving:${saving.id}`}>
         <button className="clip-open" onClick={() => open(saving)} aria-label={`Open ${name}, still saving`}>
            <div className="clip-thumbnail">
               {saving.thumbnail ? <img src={saving.thumbnail} alt="" data-ready="" /> : <span className="saving-card-shimmer skeleton" aria-hidden="true" />}
               <span className="viewed-overlay saving-overlay">
                  <LoaderCircle size={22} className="spin" aria-hidden="true" />
                  <span>Saving</span>
               </span>
            </div>
            <div className="clip-card-info">
               <h3>{name}</h3>
               <p>
                  <span className="clip-source-label">
                     {saving.icon && <ApplicationIcon src={saving.icon} size={14} />}
                     <span>Just now</span>
                  </span>
               </p>
            </div>
            <span className="clip-file-facts">
               <span />
               <span>Saving</span>
            </span>
         </button>
      </article>
   );
}
