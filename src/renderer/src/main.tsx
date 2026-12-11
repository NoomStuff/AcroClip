import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createErrorReporter } from "./error-reporting";
import "./styles.css";
import { installKeyboardMode } from "./keyboard-mode";
import { tones } from "../../shared/palette";

const reportError = createErrorReporter((error) => window.acroClip.reportError(error));
window.addEventListener("error", (event) =>
   reportError("error", event.error ?? event.message, event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined)
);
window.addEventListener("unhandledrejection", (event) => reportError("rejection", event.reason));

installKeyboardMode();
for (const [name, value] of Object.entries(tones)) document.documentElement.style.setProperty(`--tone-${name}`, value);

createRoot(document.getElementById("root")!, {
   onUncaughtError: (error, info) => reportError("react", error, info.componentStack ?? undefined),
   onCaughtError: (error, info) => reportError("react", error, info.componentStack ?? undefined),
}).render(
   <React.StrictMode>
      <App />
   </React.StrictMode>
);
