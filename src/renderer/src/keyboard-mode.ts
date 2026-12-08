const shortcuts = new WeakSet<Event>();
export function markShortcut(event: KeyboardEvent): void {
   shortcuts.add(event);
}

const navigation = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Enter", " "]);
const textEntry = 'textarea, [contenteditable="true"], input:not([type="range"], [type="checkbox"], [type="radio"], [type="button"], [type="submit"])';

export function navigatesByKeyboard(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">, target: Element | null, shortcut: boolean): boolean {
   if (event.key === "Tab") return true;
   if (shortcut || event.ctrlKey || event.metaKey || event.altKey || !navigation.has(event.key)) return false;
   return !target?.closest(textEntry);
}

export function installKeyboardMode(root: HTMLElement = document.documentElement): void {
   document.addEventListener(
      "keydown",
      (event) => {
         const target = event.target instanceof Element ? event.target : null;
         // The shortcut handler runs after this capture listener, so the decision waits for it.
         setTimeout(() => {
            if (navigatesByKeyboard(event, target, shortcuts.has(event))) root.dataset["keyboard"] = "true";
         });
      },
      true
   );
   document.addEventListener(
      "pointerdown",
      () => {
         delete root.dataset["keyboard"];
      },
      true
   );
}
