import type { Ref } from "react";
import { Folder, FolderOpen } from "lucide-react";
import { folderName } from "./format";
import { Button, IconButton } from "./ui";

export function FolderPicker({
   path,
   onChoose,
   onReveal,
   revealDisabled = false,
   navigationHighlighted = false,
   disabled = false,
   ref,
}: {
   path: string;
   onChoose: () => void;
   onReveal?: () => void;
   revealDisabled?: boolean;
   navigationHighlighted?: boolean;
   disabled?: boolean;
   ref?: Ref<HTMLDivElement>;
}) {
   return (
      <div
         className="settings-row settings-surface"
         ref={ref}
         role="group"
         aria-label="Collection folder"
         tabIndex={-1}
         data-navigation-highlight={navigationHighlighted || undefined}
      >
         <Folder className="settings-row-icon" size={21} aria-hidden="true" />
         <div className="settings-row-copy">
            <p className="field-label truncate">{path ? folderName(path) : "No folder selected"}</p>
            {path && (
               <p className="field-detail truncate" data-tooltip={path} data-tooltip-overflow="">
                  {path}
               </p>
            )}
         </div>
         {onReveal && (
            <IconButton label="Open collection folder" disabled={revealDisabled || !path} onClick={onReveal}>
               <FolderOpen size={17} />
            </IconButton>
         )}
         <Button data-choose-folder disabled={disabled} onClick={onChoose}>
            {path ? "Change folder" : "Choose folder"}
         </Button>
      </div>
   );
}
