import { api } from "../desktop";

/** Fades the menu out. The game gets its controls back right away, and the window goes once the fade is over. */
export function leave(): void {
   if ("leaving" in document.body.dataset) return;
   document.body.dataset["leaving"] = "";
   api.closeOverlay();
}

/** Gets the page ready to open again. */
export function reset(): void {
   delete document.body.dataset["leaving"];
   delete document.body.dataset["open"];
}
