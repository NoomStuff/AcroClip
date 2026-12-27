import type { CaptureSource, GameCandidate, RecordingCapabilities, SourceKind, Preferences, RecorderState } from "./types";

export function bufferedCaptureSource(recorder: RecorderState) {
   const source = recorder.bufferedSourceName
      ? { name: recorder.bufferedSourceName, id: recorder.bufferedSourceId, kind: recorder.bufferedSourceKind }
      : { name: recorder.sourceName, id: recorder.sourceId, kind: recorder.sourceKind };
   return source.kind === "screen" ? { ...source, name: "Desktop" } : source;
}

export const portalScreenId = "portal:screen";
export const portalWindowId = "portal:window";
export interface NativeScreen {
   id: string;
   name: string;
   x: number;
   y: number;
   width: number;
   height: number;
}
export type PickerState = NonNullable<CaptureSource["picker"]>;
export interface PortalPicks {
   screen: PickerState;
   app: PickerState;
   size?: { width: number; height: number };
}
function screenNames(screens: NativeScreen[]): string[] {
   const builtIn = (screen: NativeScreen) => /^(eDP|LVDS|DSI)/i.test(screen.id);
   const model = (screen: NativeScreen) => {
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
// Chromium numbers screens by enumeration order, which can change after a restart, while \\.\DISPLAYn usually matches the number in Windows display settings.
export function windowsScreenNames(sources: CaptureSource[], monitors: NativeScreen[]): CaptureSource[] {
   const screens = sources.filter((source) => source.kind === "screen");
   if (screens.length < 2) return sources;
   const near = (a: number, b: number) => Math.abs(a - b) <= 2;
   const numbers = new Map(
      screens.map((source) => {
         const b = source.bounds;
         const monitor = b && monitors.find((m) => near(m.x, b.x) && near(m.y, b.y) && near(m.width, b.width) && near(m.height, b.height));
         const number = monitor && /DISPLAY(\d+)$/i.exec(monitor.id)?.[1];
         return [source.id, number ? Number(number) : 0];
      })
   );
   const found = [...numbers.values()];
   if (found.includes(0) || new Set(found).size !== found.length) return sources;
   // Settings numbers displays 1 to N in \\.\DISPLAYn order, but those device numbers can skip, so rank them.
   const ranked = found.toSorted((a, b) => a - b);
   return sources.map((source) => (source.kind === "screen" ? { ...source, name: `Screen ${ranked.indexOf(numbers.get(source.id)!) + 1}` } : source));
}
export function waylandSources(
   capabilities: RecordingCapabilities,
   candidates: GameCandidate[] = [],
   screens: NativeScreen[] = [],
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

function screenScheme(id: string): "picker" | "numbered" | "connector" | null {
   if (id === portalScreenId) return "picker";
   if (/^screen:-?\d+:-?\d+$/.test(id)) return "numbered";
   return /^screen:[A-Za-z]+[A-Za-z0-9]*(-[A-Z])?-\d+$/.test(id) ? "connector" : null;
}
/** Numbered screen IDs follow enumeration order, which can change after a restart, while a screen keeps its place on the desktop. */
export function screenPlacement(source: Pick<CaptureSource, "kind" | "bounds">): string {
   const bounds = source.kind === "screen" ? source.bounds : undefined;
   return bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : "";
}
/** Where a saved screen sits, for use before the screens are listed. */
export function placedBounds(placement: string): CaptureSource["bounds"] {
   const [x, y, width, height] = placement.split(",").map(Number);
   return [x, y, width, height].every(Number.isInteger) && width && height ? { x: x!, y: y!, width, height } : undefined;
}
export function selectedCaptureSource(sources: CaptureSource[], preferences: Pick<Preferences, "sourceKind" | "sourceId">): CaptureSource | undefined {
   if (preferences.sourceKind === "auto") return undefined;
   const exact = sources.find((source) => source.kind === preferences.sourceKind && source.id === preferences.sourceId);
   if (exact || preferences.sourceKind !== "screen") return exact;
   const first = sources.find((source) => source.kind === "screen");
   const saved = screenScheme(preferences.sourceId),
      offered = first && screenScheme(first.id);
   return !preferences.sourceId || (saved && offered && saved !== offered) ? first : undefined;
}

// Match the application's current window, so restarting the app keeps the saved choice.
export function captureSourceFor(
   sources: CaptureSource[],
   preferences: Pick<Preferences, "sourceKind" | "sourceId" | "sourceApplicationId"> & Partial<Pick<Preferences, "sourceScreen">>
): CaptureSource | undefined {
   if (preferences.sourceKind === "screen" && preferences.sourceScreen) {
      const placed = sources.filter((source) => screenPlacement(source) === preferences.sourceScreen);
      if (placed.length === 1) return placed[0];
   }
   const exact = selectedCaptureSource(sources, preferences);
   if (exact || preferences.sourceKind !== "app" || !preferences.sourceApplicationId) return exact;
   return sources.find((source) => source.kind === "app" && source.applicationId === preferences.sourceApplicationId);
}

/** Saves where a newly chosen screen sits, or which app a window belongs to. Auto's fallback is a screen too. */
export function describeCaptureSource(next: Preferences, previous: Preferences, sources: CaptureSource[]): Preferences {
   const unchanged = next.sourceId === previous.sourceId;
   const source = sources.find((item) => item.id === next.sourceId);
   if (next.sourceKind !== "app") return unchanged && previous.sourceKind !== "app" ? next : { ...next, sourceScreen: source ? screenPlacement(source) : "" };
   if (!next.sourceId || (unchanged && next.sourceApplicationId)) return next;
   if (!source?.applicationId) return { ...next, sourceApplicationId: "", sourceApplicationName: "" };
   return { ...next, sourceApplicationId: source.applicationId, sourceApplicationName: source.applicationName ?? source.name };
}

export function previewCaptureSource(
   sources: CaptureSource[],
   preferences: Pick<Preferences, "sourceKind" | "sourceId" | "sourceApplicationId" | "desktopFallback"> & Partial<Pick<Preferences, "sourceScreen">>,
   recorder: RecorderState
): CaptureSource | undefined {
   if (preferences.sourceKind !== "auto") return captureSourceFor(sources, preferences);
   if ((recorder.state !== "recording" && recorder.state !== "waiting") || (recorder.sourceKind !== "app" && !preferences.desktopFallback)) return undefined;
   return sources.find(
      (source) => source.id === recorder.sourceId || (source.id.startsWith("window:") && source.id.split(":")[1] === recorder.sourceId?.split(":")[1])
   );
}
