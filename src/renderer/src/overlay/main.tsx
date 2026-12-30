import React from "react";
import { flushSync } from "react-dom";
import type { OverlayView } from "../../../shared/types";
import { api } from "../desktop";
import { mountPage } from "../page";
import { leave, reset } from "./leave";
import { Overlay } from "./Overlay";

/** The menu opens without its thumbnails when they take longer than this. */
const thumbnailWaitMs = 200;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const loaded = async (url: string) => {
   const image = new Image();
   image.src = url;
   await image.decode().catch(() => undefined);
};

const root = mountPage();
let shown: OverlayView | undefined;
/** Starts the menu over each time it opens. */
let turn = 0;
const show = (view: OverlayView) => {
   const opens = view.open && !shown?.open;
   if (!view.open && shown?.open) {
      reset();
      turn++;
   }
   shown = view;
   // Without it, React starts listening to keys a moment after the clips show, and drops the ones pressed in between.
   flushSync(() =>
      root.render(
         <React.StrictMode>
            <Overlay key={turn} view={view} />
         </React.StrictMode>
      )
   );
   const thumbnails = view.clips.slice(0, 3).flatMap((clip) => clip.thumbnail || []);
   if (opens)
      void Promise.race([Promise.all(thumbnails.map(loaded)), wait(thumbnailWaitMs)]).then(() => {
         if (shown?.open) document.body.dataset["open"] = "";
      });
};
api.onEvent((event) => {
   if (event.type === "overlay") show(event.view);
   else if (event.type === "overlay-close") leave();
});
void api.overlay().then((view) => {
   if (!shown) show(view);
});
