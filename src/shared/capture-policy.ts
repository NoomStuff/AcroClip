import type { CaptureSource, GameCandidate, RecordingCapabilities, SourceKind, Preferences, RecorderState } from "./types";

export function bufferedCaptureSource(recorder: RecorderState) {
   const source = recorder.bufferedSourceName
      ? { name: recorder.bufferedSourceName, id: recorder.bufferedSourceId, kind: recorder.bufferedSourceKind }
      : { name: recorder.sourceName, id: recorder.sourceId, kind: recorder.sourceKind };
   return source.kind === "screen" ? { ...source, name: "Desktop" } : source;
}

export const portalScreenId = "portal:screen";
export const portalWindowId = "portal:window";
/** A screen the Wayland desktop named itself. */
export interface WaylandScreen {
   /** Its connector, such as "DP-1". */
   id: string;
   /** Its model, or empty. */
   name: string;
   x: number;
   y: number;
   width: number;
   height: number;
}
export type PickerState = NonNullable<CaptureSource["picker"]>;
/** What the desktop's picker has to offer, and the size of the one it shares. */
export interface PortalPicks {
   screen: PickerState;
   app: PickerState;
   size?: { width: number; height: number };
}
/** What people call each screen: the model when there is one, the connector when two would read the same. */
export function screenNames(screens: WaylandScreen[]): string[] {
   const builtIn = (screen: WaylandScreen) => /^(eDP|LVDS|DSI)/i.test(screen.id);
   const model = (screen: WaylandScreen) => {
      // "Dell Inc. DELL U2720Q" and "Samsung Electric Company LS27A600U" read as "DELL U2720Q" and "Samsung LS27A600U".
      const words = screen.name.trim().split(/\s+/);
      const company = words.findLastIndex((word) => /^(inc|corp|corporation|co|company|ltd|llc|gmbh|electronics|technologies|computer)[.,]*$/i.test(word));
      const name = company > 0 && company < words.length - 1 ? words.slice(company + 1) : words;
      const brand = words[0]!;
      if (name !== words && name[0]!.toLowerCase() !== brand.toLowerCase()) name.unshift(brand);
      const label = name.join(" ");
      // Virtual and unidentified screens report placeholders such as "0x0000".
      return /[a-z]/i.test(label) && !/^(0x|unknown)/i.test(name.at(-1)!) && !/^(0x|unknown)/i.test(label) ? label : "";
   };
   if (screens.length === 1) return [builtIn(screens[0]!) ? "Built-in screen" : model(screens[0]!) || "Desktop"];
   const plain = screens.map((screen, index) => (builtIn(screen) ? "Built-in screen" : model(screen) || `Screen ${index + 1}`));
   return plain.map((name, index) => (plain.filter((other) => other === name).length > 1 ? `${name} (${screens[index]!.id})` : name));
}
/** The sources of a Wayland session, or null when this isn't one. Icons and application names come later. */
export function waylandSources(
   capabilities: RecordingCapabilities,
   candidates: GameCandidate[] = [],
   screens: WaylandScreen[] = [],
   picked: PortalPicks = { screen: "choose", app: "choose" }
): CaptureSource[] | null {
   if (!capabilities.captureBackend) return null;
   if (!capabilities.supported || !capabilities.sourceKinds?.includes("screen")) return [];
   const direct = capabilities.captureBackend === "wayland-direct";
   if (!direct && !capabilities.portalPicker) return [];
   const names = screenNames(screens);
   const size = (state: PickerState) => (state === "shared" && picked.size ? { pixelSize: picked.size } : {});
   const sources: CaptureSource[] = direct
      ? screens.map((screen, index) => ({
           id: `screen:${screen.id}`,
           name: names[index]!,
           kind: "screen",
           thumbnail: "",
           pixelSize: { width: screen.width, height: screen.height },
        }))
      : [
           {
              id: portalScreenId,
              name: picked.screen === "choose" ? "Choose a screen" : "Shared screen",
              kind: "screen",
              thumbnail: "",
              picker: picked.screen,
              ...size(picked.screen),
           },
        ];
   if (!capabilities.sourceKinds.includes("app")) return sources;
   if (capabilities.applicationBackend)
      for (const candidate of candidates)
         if (/^window:[1-9]\d*:0$/.test(candidate.id) && candidate.pid > 0 && candidate.name.trim())
            sources.push({
               id: candidate.id,
               name: candidate.name,
               kind: "app",
               thumbnail: "",
               processId: candidate.pid,
               ...(candidate.gameName ? { gameName: candidate.gameName } : {}),
               ...(candidate.pixelSize ? { pixelSize: candidate.pixelSize } : {}),
            });
   if (!direct && capabilities.portalWindows)
      sources.push({
         id: portalWindowId,
         name: picked.app === "choose" ? "Choose a window" : "Shared window",
         kind: "app",
         thumbnail: "",
         picker: picked.app,
         ...size(picked.app),
      });
   return sources;
}
export function sourceChoices(
   sources: CaptureSource[],
   capabilities?: RecordingCapabilities | null
): { value: SourceKind; label: string; disabled?: boolean }[] {
   const wayland = !!capabilities?.captureBackend || sources.some((source) => source.picker);
   const unavailable = (kind: SourceKind) =>
      wayland &&
      !(
         capabilities?.supported &&
         capabilities.sourceKinds?.includes(kind) &&
         (capabilities.applicationBackend || (kind === "app" && capabilities.portalWindows))
      );
   return [
      { value: "screen", label: "Screen" },
      { value: "app", label: "App", disabled: unavailable("app") },
      { value: "auto", label: "Auto", disabled: unavailable("auto") },
   ];
}

/** X11, direct Wayland and picker sessions name screens differently: "screen:5:0", "screen:DP-1" and "portal:screen". */
function screenScheme(id: string): "picker" | "numbered" | "connector" | null {
   if (id === portalScreenId) return "picker";
   if (/^screen:-?\d+:-?\d+$/.test(id)) return "numbered";
   return /^screen:[A-Za-z]+[A-Za-z0-9]*(-[A-Z])?-\d+$/.test(id) ? "connector" : null;
}
export function selectedCaptureSource(sources: CaptureSource[], preferences: Pick<Preferences, "sourceKind" | "sourceId">): CaptureSource | undefined {
   if (preferences.sourceKind === "auto") return undefined;
   const exact = sources.find((source) => source.kind === preferences.sourceKind && source.id === preferences.sourceId);
   if (exact || preferences.sourceKind !== "screen") return exact;
   const first = sources.find((source) => source.kind === "screen");
   // A choice saved in another kind of session names nothing here, so it counts as no choice.
   const saved = screenScheme(preferences.sourceId),
      offered = first && screenScheme(first.id);
   return !preferences.sourceId || (saved && offered && saved !== offered) ? first : undefined;
}

/**
 * The window to capture for the saved source. An app source whose window has closed matches the
 * same application's current window, so restarting the app doesn't lose the choice.
 */
export function captureSourceFor(
   sources: CaptureSource[],
   preferences: Pick<Preferences, "sourceKind" | "sourceId" | "sourceApplicationId">
): CaptureSource | undefined {
   const exact = selectedCaptureSource(sources, preferences);
   if (exact || preferences.sourceKind !== "app" || !preferences.sourceApplicationId) return exact;
   return sources.find((source) => source.kind === "app" && source.applicationId === preferences.sourceApplicationId);
}

export function previewCaptureSource(
   sources: CaptureSource[],
   preferences: Pick<Preferences, "sourceKind" | "sourceId" | "sourceApplicationId" | "desktopFallback">,
   recorder: RecorderState
): CaptureSource | undefined {
   if (preferences.sourceKind !== "auto") return captureSourceFor(sources, preferences);
   if ((recorder.state !== "recording" && recorder.state !== "waiting") || (recorder.sourceKind !== "app" && !preferences.desktopFallback)) return undefined;
   return sources.find(
      (source) => source.id === recorder.sourceId || (source.id.startsWith("window:") && source.id.split(":")[1] === recorder.sourceId?.split(":")[1])
   );
}
