import { useCallback, useEffect, useRef, useState } from "react";
import type { Ref } from "react";
import { Check, Copy, LoaderCircle, Play, Tag, Trash2 } from "lucide-react";
import type { Category, Clip, OverlayView } from "../../../shared/types";
import { formatBinding } from "../../../shared/shortcuts";
import { undoSeconds } from "../../../shared/undo";
import { categoryStyle } from "../category-color";
import { CategoryMark } from "../CategoryMark";
import { ClipName } from "../ClipName";
import { clipFiles, copyLabel, readyToSend } from "../clip-files";
import { api, describeError } from "../desktop";
import { age, formatTime } from "../format";
import { Menu } from "../Menu";
import { MenuCheckboxItem } from "../MenuSubmenu";
import { MotionFlow } from "../MotionFlow";
import { useArrivals } from "../saving-clips";
import { TagArrival, useNewTags } from "../tag-arrival";
import { TooltipLayer } from "../Tooltip";
import { IconButton } from "../ui";
import { useExitValue } from "../useExitValue";
import { ClipPreview, previewLeaveMs } from "./ClipPreview";
import { deckCards, type DeckCard as Card } from "./deck-cards";
import { Dots } from "./Dots";
import { leave } from "./leave";
import { peeking, useDeckMotion } from "./useDeckMotion";
import { useTagChanges } from "./useTagChanges";
import { useWheel } from "./useWheel";

/** Cards kept around on both sides of the front one, so a quick scroll doesn't run out of them. */
const nearby = 5;
/** Until the menu opens, the cards behind the front one stay tucked under it. */
const tucked = 0.3;
const deleteMs = 280;
/** Opening a video holds up drawing for up to 160 ms, so the first preview waits until the menu has faded in. Matches Overlay.css. */
const arriveMs = 360;
/** Moves closer together than this are scrolling past clips. */
const hurryMs = 300;
/** Tags show their names up to this many, and only their icons beyond. */
const namedTags = 10;

export function Overlay({ view }: { view: OverlayView }) {
   const { clips, categories } = view;
   const arrivals = useArrivals(view.saving, clips, view.platform);
   const places = useRef(new Map<string, string>());
   const cards = deckCards(view, arrivals, places.current);
   // Nothing picked follows the newest clip, also when another one lands.
   const [picked, setPicked] = useState<{ id: string; index: number } | null>(null);
   const found = picked ? cards.findIndex((card) => card.id === picked.id) : 0;
   // A clip that's gone makes room for the one before it.
   const index = Math.max(0, Math.min(cards.length - 1, found >= 0 ? found : picked!.index));
   const front = cards[index];
   const clip = front?.clip;

   const [arrived, setArrived] = useState(false);
   useEffect(() => {
      if (!view.open) return setArrived(false);
      const timer = setTimeout(() => setArrived(true), arriveMs);
      return () => clearTimeout(timer);
   }, [view.open]);

   const [hurried, setHurried] = useState(false);
   const movedAt = useRef(-Infinity);

   const createdAt = clip?.createdAt ?? Infinity;
   const [caption, setCaption] = useState<{ key: string | undefined; busy: Card["busy"]; createdAt: number; from?: "above" | "below" }>({
      key: front?.key,
      busy: front?.busy,
      createdAt,
   });
   // A clip that's done saving is news as well, which comes from below.
   if (caption.key !== front?.key || caption.busy !== front?.busy)
      setCaption({
         key: front?.key,
         busy: front?.busy,
         createdAt,
         from: caption.key !== front?.key && createdAt < caption.createdAt ? "above" : "below",
      });

   const [deleting, setDeleting] = useState<Card | null>(null);
   const gone = deleting && !cards.some((card) => card.id === deleting.id) ? deleting : null;
   const isGone = !!gone;
   useEffect(() => {
      if (!isGone) return;
      const timer = setTimeout(() => setDeleting(null), deleteMs);
      return () => clearTimeout(timer);
   }, [isGone]);

   const [tagging, setTagging] = useState(false);
   const [copied, setCopied] = useState("");
   const [problem, setProblem] = useState("");
   const [deleted, setDeleted] = useState<readonly string[]>([]);
   const undoable = useExitValue(deleted.length || null, 180);
   useEffect(() => {
      setCopied("");
      setProblem("");
   }, [front?.id]);
   useEffect(() => {
      if (!copied) return;
      const timer = setTimeout(() => setCopied(""), 1600);
      return () => clearTimeout(timer);
   }, [copied]);
   useEffect(() => {
      if (!deleted.length) return;
      const timer = setTimeout(() => setDeleted([]), undoSeconds * 1000);
      return () => clearTimeout(timer);
   }, [deleted]);

   const attempt = useCallback((action: () => Promise<unknown>) => {
      setProblem("");
      return action().then(
         () => true,
         (error: unknown) => {
            setProblem(describeError(error));
            return false;
         }
      );
   }, []);

   const around = cards.slice(Math.max(0, index - nearby), index + nearby + 1).map((card) => ({ card, depth: cards.indexOf(card) - index }));
   const deck = useDeckMotion(
      {
         depths: new Map(around.map(({ card, depth }) => [card.key, view.open ? depth : depth * tucked])),
         newer: index,
         older: cards.length - 1 - index,
      },
      (by) => step(by)
   );
   /** Moves to an older clip with 1 and a newer one with -1. */
   const step = (by: 1 | -1) => {
      // The arrows move the deck, so a button that was used before doesn't keep the focus.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const next = index + by;
      if (cards[next]) pick(next);
      else deck.motion.bump(by);
   };
   const pick = (next: number) => {
      if (next === index) return;
      const now = performance.now();
      setHurried(now - movedAt.current < hurryMs);
      movedAt.current = now;
      setPicked(next === 0 ? null : { id: cards[next]!.id, index: next });
   };
   useWheel({ step, pull: deck.motion.pull, release: deck.motion.release });
   const open = async () => {
      if (clip && (await attempt(() => api.openClip(clip.id)))) leave();
   };
   const changes = useTagChanges((clipId, tagId, tagged) => attempt(() => api.tagClips([clipId], tagId, tagged)));
   const tags = clip ? categories.filter((category) => changes.tagged(clip, category.id)) : [];
   const toggleTag = (tagId: string | undefined) => {
      if (clip && tagId) void changes.toggle(clip, tagId);
   };
   const file = clip && (readyToSend(clip, view.shareSizeMB) ?? clipFiles(clip).original);
   const copy = async () => {
      if (clip && file?.available && (await attempt(() => api.copyFile(file.path)))) setCopied(clip.id);
   };
   const rename = (name: string) => (clip ? attempt(() => api.renameClip(clip.id, name)) : Promise.resolve(false));
   const remove = async () => {
      if (!front || !clip || deleted.includes(clip.id)) return;
      const { id } = clip;
      setDeleting(front);
      if (await attempt(() => api.deleteClip(id))) setDeleted((ids) => [...ids, id]);
      else setDeleting(null);
   };
   const undo = async () => {
      const last = deleted.at(-1);
      if (!last) return;
      if (await attempt(() => api.undoDelete())) setPicked({ id: last, index });
      setDeleted((ids) => ids.filter((id) => id !== last));
   };

   const press = (event: KeyboardEvent): (() => unknown) | undefined => {
      const command = event.ctrlKey || event.metaKey;
      if (command && event.code === "KeyC") return copy;
      if (command && event.code === "KeyZ") return undo;
      if (command || event.altKey) return undefined;
      const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1];
      if (digit) return () => toggleTag(categories[Number(digit) - 1]?.id);
      switch (event.key) {
         case "Escape":
            return tagging ? undefined : leave;
         case "PageUp":
         case "ArrowUp":
         case "ArrowLeft":
            return () => step(1);
         case "PageDown":
         case "ArrowDown":
         case "ArrowRight":
            return () => step(-1);
         case "Enter":
            return event.target instanceof HTMLButtonElement ? undefined : open;
         case "Delete":
            return remove;
         case "F2":
            return () => window.dispatchEvent(new CustomEvent("acroclip-shortcut", { detail: "renameClip" }));
         default:
            return undefined;
      }
   };
   const pressRef = useRef(press);
   pressRef.current = press;
   useEffect(() => {
      const down = (event: KeyboardEvent) => {
         if (writing()) return;
         const action = pressRef.current(event);
         if (!action) return;
         event.preventDefault();
         if (!event.repeat || /^(?:Page|Arrow)/.test(event.key)) action();
      };
      window.addEventListener("keydown", down);
      return () => window.removeEventListener("keydown", down);
   }, []);

   // A click next to an open menu only closes that menu, and one next to the name being edited only saves that.
   const dismissing = useRef(false);
   // Letting go next to a clip that was pressed only cancels the press.
   const outside = useRef(false);
   return (
      <main
         className="overlay"
         onPointerDownCapture={(event) => {
            const name = writing();
            dismissing.current = tagging || (!!name && event.target !== name);
            outside.current = event.target === event.currentTarget;
         }}
         onMouseDown={(event) => {
            const name = writing();
            if (name && event.target === name) return;
            name?.blur();
            event.preventDefault();
         }}
         onClickCapture={(event) => {
            if (dismissing.current && !(event.target as Element).closest(".menu, .overlay-actions, .overlay-dots")) event.stopPropagation();
         }}
         onClick={(event) => outside.current && event.target === event.currentTarget && leave()}
      >
         {front || gone ? (
            <div className="overlay-clip">
               <div className="overlay-deck">
                  {[...(gone ? [{ card: gone, depth: 0 }] : []), ...around].map(({ card, depth }) => (
                     <DeckCard
                        key={card.key}
                        card={card}
                        cardRef={deck.ref(card.key)}
                        depth={depth}
                        gone={card === gone}
                        playing={view.open && arrived}
                        hurried={hurried}
                        onClick={depth ? () => pick(index + depth) : () => void open()}
                     />
                  ))}
               </div>
               {front && (
                  <div className="overlay-line">
                     <Caption
                        key={`${front.key}:${front.busy}`}
                        clip={clip}
                        busy={front.busy}
                        tags={tags}
                        problem={problem}
                        from={caption.from}
                        rename={rename}
                     />
                     <div className="overlay-actions">
                        {categories.length > 0 &&
                           (clip ? (
                              <Menu label="Tags" trigger={<Tag size={21} />} onOpenChange={setTagging}>
                                 {categories.map((category, position) => (
                                    <MenuCheckboxItem
                                       key={category.id}
                                       style={categoryStyle(category.color)}
                                       bind={position < 9 ? String(position + 1) : undefined}
                                       checked={tags.includes(category)}
                                       onClick={() => toggleTag(category.id)}
                                    >
                                       <CategoryMark category={category} size={15} />
                                       <span className="truncate">{category.name}</span>
                                    </MenuCheckboxItem>
                                 ))}
                              </Menu>
                           ) : (
                              <IconButton label="Tags" disabled>
                                 <Tag size={21} />
                              </IconButton>
                           ))}
                        <IconButton
                           label={copied ? "Copied" : clip && file ? copyLabel(clip, file) : "Copy clip"}
                           data-done={copied || undefined}
                           disabled={!file?.available}
                           onClick={() => void copy()}
                        >
                           {copied ? <Check key="copied" size={21} /> : <Copy key="copy" size={21} />}
                        </IconButton>
                        <IconButton label="Delete clip" disabled={!clip} onClick={() => void remove()}>
                           <Trash2 size={21} />
                        </IconButton>
                     </div>
                  </div>
               )}
            </div>
         ) : (
            <div className="overlay-empty">
               <strong>{view.capturing ? "No clips this session" : "No clips yet"}</strong>
               {view.capturing && view.saveShortcut && (
                  <p>
                     Press
                     {formatBinding(view.saveShortcut, view.platform === "darwin")
                        .split(" + ")
                        .map((key) => (
                           <kbd key={key}>{key}</kbd>
                        ))}
                     to save one
                  </p>
               )}
            </div>
         )}
         <Dots keys={cards.map((card) => card.key)} index={index} onPick={pick} />
         {undoable.value && (
            <div className="overlay-deleted" role="status" data-closing={undoable.closing || undefined} inert={undoable.closing}>
               {undoable.value === 1 ? "Clip deleted" : `${undoable.value} clips deleted`}
               <button type="button" className="button" onClick={() => void undo()}>
                  Undo
               </button>
            </div>
         )}
         <TooltipLayer />
      </main>
   );
}

function DeckCard({
   card,
   cardRef,
   depth,
   gone,
   playing,
   hurried,
   onClick,
}: {
   card: Card;
   cardRef: Ref<HTMLButtonElement>;
   depth: number;
   gone: boolean;
   playing: boolean;
   hurried: boolean;
   onClick: () => void;
}) {
   const { clip, busy } = card;
   const front = depth === 0 && !gone;
   const preview = useExitValue(front && playing && clip ? clip : null, previewLeaveMs);
   const hidden = gone || depth < 0 || depth > peeking;
   const label = clip ? `${depth ? "Show" : "Play"} ${clip.name}` : busyName(busy);
   return (
      <button
         ref={cardRef}
         type="button"
         className="overlay-card"
         style={{ zIndex: 10 - depth }}
         data-front={front || undefined}
         data-gone={gone || undefined}
         data-saving={!!busy || undefined}
         data-fit={card.whole ? "contain" : undefined}
         aria-label={label}
         tabIndex={front ? 0 : -1}
         inert={hidden}
         aria-disabled={!clip || undefined}
         onClick={clip || depth ? onClick : undefined}
      >
         <span className="overlay-face">
            {card.thumbnail && <img src={card.thumbnail} alt="" decoding="sync" draggable={false} />}
            {preview.value && <ClipPreview key={preview.value.id} clip={preview.value} leaving={preview.closing} hurried={hurried} />}
            <span className="overlay-shade" />
            {clip && clip.duration > 0 && <span className="overlay-duration tabular">{formatTime(clip.duration)}</span>}
            {clip && (
               <span className="overlay-play">
                  <Play size={30} fill="currentColor" />
               </span>
            )}
            {busy && <LoaderCircle className="overlay-saving spin" size={40} aria-hidden="true" />}
         </span>
      </button>
   );
}

/** The name while it's being edited. */
const writing = () => (document.activeElement instanceof HTMLTextAreaElement ? document.activeElement : null);

const busyName = (busy: Card["busy"]) => (busy === "extending" ? "Extending clip…" : "Saving clip…");

function Caption({
   clip,
   busy,
   tags,
   problem,
   from,
   rename,
}: {
   clip: Clip | undefined;
   busy: Card["busy"];
   tags: Category[];
   problem: string;
   from: "above" | "below" | undefined;
   rename: (name: string) => Promise<boolean>;
}) {
   const fresh = useNewTags(tags.map((category) => category.id));
   return (
      <div className="overlay-caption" data-from={from}>
         <header>
            {clip ? <ClipName name={clip.name} disabled={!!clip.originalMissing} rename={rename} /> : <h1>{busyName(busy)}</h1>}
            {clip && <time dateTime={new Date(clip.createdAt).toISOString()}>{age(clip.createdAt)}</time>}
         </header>
         {problem ? (
            <p role="alert">{problem}</p>
         ) : (
            <MotionFlow items={tags} label="Tags" className="overlay-tags">
               {(category) => (
                  // The row animates its own arrivals, except for the first one.
                  <TagArrival className="overlay-tag" fresh={fresh.has(category.id) && tags.length === 1} style={categoryStyle(category.color)}>
                     <CategoryMark category={category} size={15} />
                     {tags.length <= namedTags && <span className="truncate">{category.name}</span>}
                  </TagArrival>
               )}
            </MotionFlow>
         )}
      </div>
   );
}
