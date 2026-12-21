import type { CSSProperties } from "react";
import { AppWindow, LoaderCircle, Monitor, RefreshCw, ScreenShare, X } from "lucide-react";
import type { CaptureSource } from "../../shared/types";
import { Button } from "./ui";

export function SharedSource({
   source,
   selected,
   choosing,
   capturing,
   compact,
   select,
   choose,
   forget,
}: {
   source: CaptureSource;
   selected: boolean;
   choosing: boolean;
   capturing: boolean;
   compact: boolean;
   select: () => void;
   choose: (reuse: boolean) => void;
   forget: () => void;
}) {
   const what = source.kind === "screen" ? "screen" : "window";
   // Only a screen is restored silently: an unopened window makes the desktop picker ask again.
   const reconnect = source.picker === "remembered" && what === "window" && !capturing;
   const restoring = source.picker === "remembered" && what === "screen" && !capturing;
   const empty = choosing || reconnect || source.picker === "choose" || source.picker === "lost";
   const Icon = choosing ? LoaderCircle : empty ? ScreenShare : what === "screen" ? Monitor : AppWindow;
   const pixels = source.pixelSize;
   const [title, detail] = choosing
      ? ["Waiting for your choice", `Pick a ${what} in your desktop's list`]
      : reconnect
        ? ["Reconnect window", "The one you chose last"]
        : source.picker === "lost"
          ? [`Choose a ${what}`, `The last ${what} isn't available`]
          : empty
            ? [`Choose a ${what}`, "Your desktop shows the list"]
            : [source.name, restoring ? "Reconnecting" : pixels ? `${pixels.width} × ${pixels.height}` : "Shared by your desktop"];
   const body = (
      <>
         <span className="shared-source-frame" style={pixels && !empty ? ({ "--shape": `${pixels.width} / ${pixels.height}` } as CSSProperties) : undefined}>
            <Icon strokeWidth={1.7} className={choosing ? "spin" : undefined} />
         </span>
         <span className="shared-source-copy">
            <strong>{title}</strong>
            <span>{detail}</span>
         </span>
      </>
   );
   return (
      <div className="shared-source" data-compact={compact || undefined} data-restoring={restoring || undefined}>
         {empty ? (
            <button
               data-list-control=""
               className="shared-source-tile shared-source-choose"
               aria-busy={choosing || undefined}
               disabled={choosing}
               onClick={() => choose(reconnect)}
            >
               {body}
            </button>
         ) : (
            <div className="shared-source-tile shared-source-chosen">
               <button data-list-control="" className="shared-source-body" aria-pressed={selected} disabled={selected && !compact} onClick={select}>
                  {body}
               </button>
               <div className="shared-source-actions">
                  <Button aria-label={`Choose another ${what}`} onClick={() => choose(false)}>
                     <RefreshCw size={16} />
                     Change
                  </Button>
                  {!capturing && (
                     <Button onClick={forget}>
                        <X size={16} />
                        Stop sharing
                     </Button>
                  )}
               </div>
            </div>
         )}
      </div>
   );
}
