import { createRoot, type Root } from "react-dom/client";
import { tones } from "../../shared/palette";
import { createErrorReporter } from "./error-reporting";
import { installKeyboardMode } from "./keyboard-mode";

/** What every AcroClip page needs before it renders: errors in the log, focus rings for the keyboard, and the tones. */
export function mountPage(): Root {
   const reportError = createErrorReporter((error) => window.acroClip.reportError(error));
   window.addEventListener("error", (event) =>
      reportError("error", event.error ?? event.message, event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined)
   );
   window.addEventListener("unhandledrejection", (event) => reportError("rejection", event.reason));
   installKeyboardMode();
   for (const [name, value] of Object.entries(tones)) document.documentElement.style.setProperty(`--tone-${name}`, value);
   return createRoot(document.getElementById("root")!, {
      onUncaughtError: (error, info) => reportError("react", error, info.componentStack ?? undefined),
      onCaughtError: (error, info) => reportError("react", error, info.componentStack ?? undefined),
   });
}
