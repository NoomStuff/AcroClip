import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { CalendarDays, Eye, Folder, Gamepad2, HardDrive, Search, Tag, Timer, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Category } from "../../shared/types";
import { CategoryMark } from "./CategoryEditor";
import { applySuggestion, quoteValue, suggest } from "./clip-search";
import type { ClipSearch, SearchIndex, SearchKey, Suggestion } from "./clip-search";
import { useMenuHighlight } from "./MenuHighlight";
import { IconButton } from "./ui";

const icons: Record<SearchKey, LucideIcon> = {
   tag: Tag,
   app: Gamepad2,
   folder: Folder,
   date: CalendarDays,
   after: CalendarDays,
   before: CalendarDays,
   is: Eye,
   duration: Timer,
   size: HardDrive,
};

function SuggestionMark({ item, categories }: { item: Suggestion; categories: Category[] }) {
   const category = item.key === "tag" ? categories.find(({ name }) => name === item.value) : undefined;
   const Icon = icons[item.key];
   return category ? <CategoryMark category={category} size={15} /> : <Icon size={15} />;
}

/** The query again, drawn over the field so filters can be colored. */
function QueryText({ query, search }: { query: string; search: ClipSearch }) {
   const parts = search.terms.filter((term) => term.key);
   return (
      <>
         {parts.map((term, index) => (
            <span key={index}>
               {query.slice(index ? parts[index - 1]!.end : 0, term.start)}
               <mark data-unreadable={term.unreadable || undefined}>
                  <b>{query.slice(term.start, term.valueStart)}</b>
                  {query.slice(term.valueStart, term.end)}
               </mark>
            </span>
         ))}
         {query.slice(parts.at(-1)?.end ?? 0)}
      </>
   );
}

export function LibrarySearch({
   query,
   search,
   index,
   categories,
   onChange,
   onUse,
   inputRef,
}: {
   query: string;
   search: ClipSearch;
   index: SearchIndex | null;
   categories: Category[];
   onChange: (query: string) => void;
   /** The field got focus, so the clips need indexing. */
   onUse: () => void;
   inputRef: RefObject<HTMLInputElement | null>;
}) {
   const listId = useId();
   const text = useRef<HTMLDivElement>(null);
   const list = useRef<HTMLDivElement>(null);
   const highlight = useMenuHighlight();
   const [open, setOpen] = useState(false);
   const [caret, setCaret] = useState(0);
   const [active, setActive] = useState(-1);
   const nextCaret = useRef<number | null>(null);
   const suggestions = useMemo(() => (open && index ? suggest(query, caret, index) : null), [open, index, query, caret]);
   const items = suggestions?.items ?? [];
   const shown = items.length > 0;
   const current = active < items.length ? active : -1;
   const follow = () => {
      if (text.current && inputRef.current) text.current.scrollLeft = inputRef.current.scrollLeft;
   };
   useLayoutEffect(() => {
      if (nextCaret.current !== null) inputRef.current?.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = null;
      follow();
   });
   useEffect(() => {
      list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
   }, [current]);
   const accept = (item: Suggestion) => {
      const next = applySuggestion(query, suggestions!, item);
      nextCaret.current = next.caret;
      onChange(next.query);
      setCaret(next.caret);
      setActive(-1);
      setOpen(item.value === undefined);
      inputRef.current?.focus();
   };
   const change = (value: string, at: number) => {
      onChange(value);
      setCaret(at);
      setActive(-1);
      setOpen(value === "" || /\S/.test(value[at - 1] ?? ""));
   };
   return (
      <div
         className="search-input library-search"
         data-filled={query ? true : undefined}
         onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && setOpen(false)}
      >
         <Search size={16} aria-hidden="true" />
         <div className="library-search-field">
            <input
               ref={inputRef}
               role="combobox"
               aria-label="Search clips"
               aria-autocomplete="list"
               aria-expanded={shown}
               aria-controls={shown ? listId : undefined}
               aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
               autoComplete="off"
               spellCheck={false}
               placeholder="Search clips"
               value={query}
               onFocus={() => {
                  onUse();
                  setOpen(!query);
               }}
               onClick={() => !query && setOpen(true)}
               onScroll={follow}
               onSelect={(event) => setCaret(event.currentTarget.selectionEnd ?? query.length)}
               onChange={(event) => change(event.target.value, event.target.selectionEnd ?? event.target.value.length)}
               onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                     event.preventDefault();
                     const step = event.key === "ArrowDown" ? 1 : -1;
                     if (!shown) setOpen(true);
                     else setActive(current < 0 ? (step > 0 ? 0 : items.length - 1) : (current + step + items.length) % items.length);
                  } else if (event.key === "Tab" && !event.shiftKey && shown && query) {
                     event.preventDefault();
                     accept(items[Math.max(0, current)]!);
                  } else if (event.key === "Enter") {
                     if (event.ctrlKey || event.metaKey) return;
                     if (shown && current >= 0) accept(items[current]!);
                     else setOpen(false);
                  } else if (event.key === "Escape") {
                     event.preventDefault();
                     event.stopPropagation();
                     if (shown && query) setOpen(false);
                     else if (query) change("", 0);
                     else event.currentTarget.blur();
                  }
               }}
            />
            <div ref={text} className="library-search-text" aria-hidden="true">
               <QueryText query={query} search={search} />
            </div>
         </div>
         {query && (
            <IconButton
               label="Clear search"
               onClick={() => {
                  inputRef.current?.focus();
                  change("", 0);
               }}
            >
               <X size={13} />
            </IconButton>
         )}
         {shown && (
            <div
               ref={list}
               id={listId}
               className="select-menu library-search-menu"
               role="listbox"
               aria-label="Search suggestions"
               onPointerDown={(event) => event.preventDefault()}
               {...highlight.handlers}
            >
               {highlight.highlight}
               {items.map((item, position) => (
                  <button
                     key={`${item.key}:${item.value ?? ""}`}
                     id={`${listId}-${position}`}
                     type="button"
                     role="option"
                     tabIndex={-1}
                     aria-selected={position === current}
                     data-active={position === current || undefined}
                     onClick={() => accept(item)}
                  >
                     <SuggestionMark item={item} categories={categories} />
                     <span className="truncate">
                        <b>{item.key}:</b>
                        {item.value !== undefined && quoteValue(item.value)}
                     </span>
                     <small className="truncate">{item.count ?? item.example}</small>
                  </button>
               ))}
            </div>
         )}
      </div>
   );
}
