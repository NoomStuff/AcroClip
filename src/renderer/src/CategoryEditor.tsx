import { useState } from "react";
import { defaultTagColor, tagTones, toneLabel, tones } from "../../shared/palette";
import { ChevronDown, Pipette, Check, Plus } from "lucide-react";
import type { Category } from "../../shared/types";
import { Button } from "./ui";
import { Menu } from "./Menu";
import { DialogPanel } from "./Dialog";
import { api } from "./desktop";
import type { Run } from "./desktop";
import { CategoryMark, icons } from "./CategoryMark";
const colorNames: Record<string, string> = Object.fromEntries(tagTones.map((tone) => [tones[tone], toneLabel(tone)]));
const colors: string[] = tagTones.map((tone) => tones[tone]);
export function CategoryEditor({
   category,
   clipId,
   close,
   run,
}: {
   category?: Category | undefined;
   clipId?: string | undefined;
   close: () => void;
   run: Run;
}) {
   const [name, setName] = useState(category?.name ?? ""),
      [color, setColor] = useState(category?.color ?? defaultTagColor),
      [icon, setIcon] = useState(category?.icon ?? "tag"),
      [busy, setBusy] = useState(false);
   const save = async () => {
      setBusy(true);
      const request = { name: name.trim(), color, icon };
      if (
         await run(() =>
            category ? api.category("update", { id: category.id, ...request }) : api.category("create", { ...request, ...(clipId ? { clipId } : {}) })
         )
      )
         close();
      setBusy(false);
   };
   return (
      <DialogPanel title={category ? "Edit tag" : "New tag"} close={close} className="category-editor" closeLabel="Close tag editor">
         <form
            onSubmit={(event) => {
               event.preventDefault();
               void save();
            }}
         >
            <label className="category-name-input">
               <CategoryMark category={{ color, icon }} size={20} />
               <input
                  autoFocus
                  aria-label="Tag name"
                  placeholder="Tag name"
                  maxLength={80}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  required
               />
            </label>
            <div className="category-choices" role="group" aria-label="Tag icon">
               {Object.entries(icons)
                  .slice(0, 6)
                  .map(([id, Icon]) => (
                     <button type="button" key={id} aria-label={`Icon: ${id}`} aria-pressed={icon === id} onClick={() => setIcon(id)}>
                        <Icon size={20} />
                     </button>
                  ))}
               <Menu label="More tag icons" className="category-icon-more" columns={6} trigger={<ChevronDown size={18} />}>
                  {Object.entries(icons).map(([id, Icon]) => (
                     <button
                        type="button"
                        role="menuitemradio"
                        tabIndex={-1}
                        key={id}
                        aria-label={`Icon: ${id}`}
                        aria-checked={icon === id}
                        onClick={() => setIcon(id)}
                     >
                        <Icon size={20} />
                     </button>
                  ))}
               </Menu>
            </div>
            <div className="category-choices" role="group" aria-label="Tag color">
               {colors.map((value) => (
                  <button type="button" key={value} aria-label={`Color ${colorNames[value]}`} aria-pressed={color === value} onClick={() => setColor(value)}>
                     <span className="category-swatch" aria-hidden="true" style={{ background: value }} />
                  </button>
               ))}
               <label data-selected={!colors.includes(color) || undefined}>
                  <span className="category-swatch" aria-hidden="true" style={{ background: color }}>
                     <Pipette size={16} />
                  </span>
                  <input type="color" aria-label="Custom tag color" value={color} onChange={(event) => setColor(event.target.value)} />
               </label>
            </div>
            <div className="dialog-actions">
               <Button type="button" onClick={close}>
                  Cancel
               </Button>
               <Button className="primary" busy={busy} disabled={!name.trim()} type="submit">
                  {category ? <Check size={16} /> : <Plus size={16} />}
                  {category ? "Save" : "Create"}
               </Button>
            </div>
         </form>
      </DialogPanel>
   );
}
