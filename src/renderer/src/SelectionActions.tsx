import { CircleCheck, Copy, FolderInput, Tag, Trash2, X } from "lucide-react";
import type { Ref } from "react";
import type { Category } from "../../shared/types";
import { CategoryMark } from "./CategoryEditor";
import { categoryStyle } from "./category-color";
import { defaultClipFile } from "./clip-files";
import { api, reportFeedback } from "./desktop";
import type { Run } from "./desktop";
import { countClips, formatSize } from "./format";
import { Menu, MenuItem } from "./Menu";
import { MenuCheckboxItem, MenuSubmenu } from "./MenuSubmenu";
import { Button, IconButton } from "./ui";
import type { ClipSelection } from "./useClipSelection";

interface SelectionProps {
   selection: ClipSelection;
   categories: Category[];
   move: (ids: string[]) => void;
   run: Run;
}

export const deleteSelection = ({ clips }: ClipSelection, run: Run) => run(() => api.deleteClips(clips.map((clip) => clip.id)));

export const copySelection = ({ clips }: ClipSelection, run: Run) =>
   run(async () => {
      const files = clips.flatMap((clip) => defaultClipFile(clip) ?? []);
      if (!files.length) return;
      await api.copyFile(files.map((file) => file.path));
      const size = formatSize(files.reduce((total, file) => total + file.size, 0));
      reportFeedback({ kind: "notice", message: `Copied ${countClips(files.length)} · ${size}`, error: false });
   });

function TagItems({ selection: { clips }, categories, run }: Omit<SelectionProps, "move">) {
   return categories.map((category) => {
      const untagged = clips.some((clip) => !clip.categories.includes(category.id));
      return (
         <MenuCheckboxItem
            key={category.id}
            style={categoryStyle(category.color)}
            checked={!untagged}
            onClick={() =>
               void run(() =>
                  api.tagClips(
                     clips.map((clip) => clip.id),
                     category.id,
                     untagged
                  )
               )
            }
         >
            <CategoryMark category={category} size={15} />
            {category.name}
         </MenuCheckboxItem>
      );
   });
}

/** Takes the place of sorting and search in the page heading while clips are selected. */
export function SelectionTools({ ref, selection, categories, move, run }: SelectionProps & { ref: Ref<HTMLDivElement> }) {
   const { clips, clear } = selection;
   return (
      <div ref={ref} className="selection-tools" role="toolbar" aria-label="Selected clips">
         {categories.length > 0 && (
            <Menu
               label="Tag"
               trigger={
                  <>
                     <Tag size={16} />
                     <span>Tag</span>
                  </>
               }
            >
               <TagItems selection={selection} categories={categories} run={run} />
            </Menu>
         )}
         <Button className="quiet" aria-label="Move" disabled={clips.some((clip) => clip.originalMissing)} onClick={() => move(clips.map((clip) => clip.id))}>
            <FolderInput size={16} />
            <span>Move</span>
         </Button>
         <Button className="quiet danger" aria-label="Delete" onClick={() => void deleteSelection(selection, run)}>
            <Trash2 size={16} />
            <span>Delete</span>
         </Button>
         <IconButton label="Clear selection (Esc)" onClick={clear}>
            <X size={17} />
         </IconButton>
      </div>
   );
}

/** The right-click menu of a selected clip, which acts on all of them. */
export function SelectionMenu({ selection, categories, move, run }: SelectionProps) {
   const { clips, clear, selectAll } = selection;
   return (
      <>
         <MenuItem onClick={selectAll}>
            <CircleCheck size={15} />
            Select all
         </MenuItem>
         <MenuItem onClick={clear}>
            <X size={15} />
            Clear selection
         </MenuItem>
         <div className="menu-separator" role="separator" />
         {categories.length > 0 && (
            <MenuSubmenu label="Tags" icon={<Tag size={15} />}>
               <TagItems selection={selection} categories={categories} run={run} />
            </MenuSubmenu>
         )}
         <MenuItem disabled={clips.some((clip) => clip.originalMissing)} onClick={() => move(clips.map((clip) => clip.id))}>
            <FolderInput size={15} />
            Move to folder
         </MenuItem>
         <div className="menu-separator" role="separator" />
         <MenuItem onClick={() => void copySelection(selection, run)}>
            <Copy size={15} />
            Copy {clips.length === 1 ? "file" : "files"}
         </MenuItem>
         <div className="menu-separator" role="separator" />
         <MenuItem danger separated={false} onClick={() => void deleteSelection(selection, run)}>
            <Trash2 size={15} />
            Delete {countClips(clips.length)}
         </MenuItem>
      </>
   );
}
