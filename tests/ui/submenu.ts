import type { Locator } from "@playwright/test";

// Wait for the menu's scale-in animation: hovering mid-animation makes the submenu close as if the pointer left.
export async function hoverSubmenu(trigger: Locator): Promise<void> {
   await trigger.evaluate((node) =>
      Promise.all((node.closest(".floating-menu")?.getAnimations({ subtree: true }) ?? []).map((animation) => animation.finished.catch(() => undefined)))
   );
   await trigger.hover();
}
