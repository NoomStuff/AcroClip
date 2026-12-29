import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/** The clip's name, edited in place. Enter or leaving the field saves it, Escape keeps the old name. */
export function ClipName({ name, disabled, rename }: { name: string; disabled: boolean; rename: (name: string) => Promise<boolean> }) {
   const [draft, setDraft] = useState<string | null>(null);
   const field = useRef<HTMLTextAreaElement>(null);
   const editing = draft !== null;
   const edit = useCallback(() => !disabled && setDraft(name), [disabled, name]);
   useEffect(() => {
      if (editing) field.current?.select();
   }, [editing]);
   useEffect(() => {
      // The field has to be there before the next key, or what's typed right away runs shortcuts.
      const command = (event: Event) => (event as CustomEvent<string>).detail === "renameClip" && flushSync(edit);
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, [edit]);
   if (!editing)
      return (
         <h1>
            {/* A click with no detail is Enter or Space. */}
            <button
               className="clip-name"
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
         className="clip-name"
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
