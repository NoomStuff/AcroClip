import type { CSSProperties, ReactNode, RefObject } from "react";
import { AppWindow, CirclePause, Gamepad2, LoaderCircle, Monitor, RefreshCw, ScreenShare } from "lucide-react";
import { sourceChoices } from "../../shared/capture-policy";
import type { CaptureSource, Preferences, RecordingCapabilities, SourceKind } from "../../shared/types";
import { ApplicationIcon } from "./ApplicationIcon";
import { ContextHeader, Button, Empty, Field, Segmented, Select } from "./ui";
import { MotionList } from "./MotionList";
import { SelectionIndicator } from "./SelectionIndicator";
import { SharedSource } from "./SharedSource";
import { readStored, writeStored } from "./stored-state";
import type { useSourcePreview } from "./useSourcePreview";
import { SidebarTab } from "./SidebarTab";

const sourceCountKey = "acroclip.capture.source-counts";
const sourceSkeletonWidths = [64, 46, 72, 54, 60];
function sourceSkeletonRows(kind: SourceKind): number {
   return readStored(sourceCountKey, (raw) => {
      const counts: unknown = raw === null ? null : JSON.parse(raw);
      const count = counts && typeof counts === "object" && kind in counts ? (counts as Record<string, unknown>)[kind] : undefined;
      return typeof count === "number" && Number.isFinite(count) ? Math.max(1, Math.min(8, Math.round(count))) : 2;
   });
}
export function rememberSourceCounts(sources: readonly CaptureSource[]): void {
   const counts = { screen: 0, app: 0 };
   for (const source of sources) counts[source.kind]++;
   writeStored(sourceCountKey, JSON.stringify(counts));
}

/** What the preview surface shows: the live source, or why there's nothing to show yet. */
export function CapturePreview({
   preview,
   source,
   sourceKind,
   pickerPrompt,
   unavailable,
   waiting,
   paused,
   nativeScreen,
   fromRecorder,
   active,
   findingSources,
   findingGames,
   gameFound,
   awaitedApp,
}: {
   preview: ReturnType<typeof useSourcePreview>;
   source: CaptureSource | undefined;
   sourceKind: SourceKind;
   pickerPrompt: "open" | "ask" | "restoring" | "reconnect" | null;
   unavailable: boolean;
   waiting: boolean;
   paused: boolean;
   nativeScreen: boolean;
   fromRecorder: boolean;
   active: boolean;
   findingSources: boolean;
   findingGames: boolean;
   gameFound: boolean;
   /** The chosen app capture waits for, while it isn't open. */
   awaitedApp: string;
}): ReactNode {
   return (
      <>
         <canvas ref={preview.outgoing} className="preview-outgoing" aria-hidden="true" />
         {source && (pickerPrompt === "open" || pickerPrompt === "ask" || pickerPrompt === "reconnect") ? (
            <div className="empty preview-message">
               {source.kind === "screen" ? <Monitor size={30} /> : <AppWindow size={30} />}
               <h2>
                  {pickerPrompt === "open"
                     ? "Your desktop is asking what AcroClip may record."
                     : pickerPrompt === "reconnect"
                       ? "Reconnect the window to see it here."
                       : `Choose a ${source.kind === "screen" ? "screen" : "window"} to see it here.`}
               </h2>
            </div>
         ) : source && pickerPrompt === "restoring" ? (
            <div className="empty preview-message preview-discovery" role="status">
               <LoaderCircle size={30} className="preview-loading-spinner" />
               <p>Reconnecting</p>
            </div>
         ) : source && (unavailable || waiting) ? (
            <Empty
               icon={
                  source.picker ? (
                     <ScreenShare size={38} />
                  ) : source.kind === "screen" ? (
                     <Monitor size={38} />
                  ) : (
                     <ApplicationIcon src={source.appIcon} size={38} />
                  )
               }
               title={source.name}
               detail={
                  unavailable
                     ? "Live preview isn't available in this Wayland session."
                     : !active
                       ? "Start capturing to see the preview."
                       : source.kind === "screen"
                         ? "The preview starts with the first image."
                         : "The preview starts once capture finds the app."
               }
            />
         ) : source ? (
            <>
               <canvas
                  ref={preview.still}
                  className={`preview-still ${preview.cached ? "cached" : ""} ${preview.outdated ? "outdated" : ""}`}
                  aria-hidden="true"
               />
               <video
                  ref={preview.video}
                  muted
                  autoPlay
                  playsInline
                  aria-label={`Live preview of ${source.name}`}
                  className={`preview-stream ${nativeScreen ? "preview-decoder" : ""} ${preview.status === "live" ? "ready" : ""}`}
               />
               <canvas
                  ref={preview.canvas}
                  className={`preview-canvas ${(nativeScreen || fromRecorder) && preview.status === "live" ? "ready" : ""}`}
                  aria-label={`Live preview of ${source.name}`}
               />
               {(preview.status === "connecting" || (preview.status === "live" && !preview.revealed)) && (
                  <div
                     key={`${source.id}:${source.processId ?? ""}`}
                     className={`preview-loading ${preview.status === "live" ? "complete" : ""}`}
                     role={preview.status === "connecting" ? "status" : undefined}
                     aria-label={preview.status === "connecting" ? "Loading preview" : undefined}
                     aria-hidden={preview.status === "live" || undefined}
                  >
                     {!preview.cached && source.thumbnail.length > 30 && <img className="preview-poster" src={source.thumbnail} alt="" />}
                     <div className="preview-placeholder">
                        {source.kind === "screen" ? <Monitor size={48} /> : <ApplicationIcon src={source.appIcon} size={48} />}
                     </div>
                  </div>
               )}
               {/* Background mode stops the preview and meters. Without this the last frame just sits there.
                It stays mounted so it can fade out as well as in. */}
               {!unavailable && !waiting && (
                  <div
                     className="empty preview-paused"
                     data-shown={paused || undefined}
                     role={paused ? "status" : undefined}
                     aria-hidden={!paused || undefined}
                  >
                     <CirclePause size={30} />
                     <h2>{active ? "You're still capturing!" : "Preview paused"}</h2>
                     <p>The preview is paused to save resources.</p>
                  </div>
               )}
               {preview.status === "error" && (
                  <div className="empty preview-message">
                     <Monitor size={30} />
                     <h2>Preview unavailable</h2>
                     <p>{preview.error}</p>
                     <Button onClick={preview.retry}>
                        <RefreshCw size={16} />
                        Retry preview
                     </Button>
                  </div>
               )}
            </>
         ) : (sourceKind !== "auto" && findingSources) || (sourceKind === "auto" && findingGames) ? (
            <div className="empty preview-message preview-discovery" role="status">
               <LoaderCircle size={30} className="preview-loading-spinner" />
               <p>{sourceKind === "auto" ? "Finding games" : "Finding capture sources"}</p>
            </div>
         ) : (
            <Empty
               icon={sourceKind === "auto" ? <Gamepad2 size={38} /> : <Monitor size={38} />}
               title={
                  sourceKind === "auto"
                     ? active
                        ? "Waiting for a game"
                        : gameFound
                          ? "Game found"
                          : "No game running"
                     : awaitedApp
                       ? `Waiting for ${awaitedApp}`
                       : "Choose what to capture"
               }
               detail={
                  sourceKind === "auto"
                     ? gameFound
                        ? "Start capturing to keep its footage."
                        : active
                          ? "Launch a game Auto recognizes and footage starts piling up."
                          : "Start capturing, then launch a game. Missing one? Add it on the right."
                     : awaitedApp
                       ? "Capture starts when it opens."
                       : "Pick a screen or application on the right."
               }
            />
         )}
      </>
   );
}

/** The source type switch and the screens, windows or Auto's game to capture. */
export function CaptureSourcePanel({
   contentRef,
   preferences,
   sources,
   capabilities,
   autoTitle,
   detectedName,
   detectedIcon,
   findingGames,
   fallbackScreen,
   shared,
   selectable,
   kindSources,
   source,
   picking,
   active,
   sourceColor,
   phase,
   switchKind,
   save,
   choose,
   forget,
   retry,
   openGames,
}: {
   contentRef: RefObject<HTMLDivElement | null>;
   preferences: Preferences;
   sources: CaptureSource[];
   capabilities: RecordingCapabilities | null;
   autoTitle: string;
   detectedName: string | undefined;
   detectedIcon: string | undefined;
   findingGames: boolean;
   fallbackScreen: CaptureSource | undefined;
   shared: CaptureSource | undefined;
   selectable: CaptureSource[];
   kindSources: CaptureSource[];
   source: CaptureSource | undefined;
   picking: "screen" | "app" | null;
   active: boolean;
   sourceColor: string | undefined;
   phase: "loading" | "ready" | "error";
   switchKind: (kind: SourceKind) => void;
   save: (patch: Partial<Preferences>) => Promise<void>;
   choose: (kind: "screen" | "app", id: string, reuse?: boolean) => void;
   forget: (kind: "screen" | "app") => void;
   retry: () => void;
   openGames: () => void;
}) {
   return (
      <>
         <div className="source-kind fade-header">
            <Segmented label="Source type" value={preferences.sourceKind} values={sourceChoices(sources, capabilities)} onChange={switchKind} />
         </div>
         <div className="source-scroll">
            <div className="capture-source-content" ref={contentRef}>
               {preferences.sourceKind === "auto" ? (
                  <div className="auto-source">
                     <ContextHeader
                        className="detected-game"
                        status
                        title={autoTitle}
                        icon={
                           detectedName ? (
                              <ApplicationIcon size={28} src={detectedIcon} />
                           ) : findingGames ? (
                              <LoaderCircle size={28} className="spin" />
                           ) : (
                              <Gamepad2 size={28} />
                           )
                        }
                     />
                     <div className="auto-game-help">
                        <p>
                           Not seeing your game?{" "}
                           <button aria-label="Add game" onClick={openGames}>
                              Add it
                           </button>
                        </p>
                        {capabilities?.portalWindows && (
                           <p>
                              This desktop hides native Wayland games from Auto. <button onClick={() => switchKind("app")}>Choose the window</button> instead.
                           </p>
                        )}
                     </div>
                     <Field label="Screen fallback">
                        <Select
                           label="Screen fallback"
                           value={preferences.desktopFallback ? (fallbackScreen?.id ?? preferences.sourceId) : ""}
                           onChange={(id) => void save(id ? { desktopFallback: true, sourceId: id } : { desktopFallback: false })}
                        >
                           <option value="">Off</option>
                           {preferences.desktopFallback && !fallbackScreen && (
                              <option value={preferences.sourceId} disabled>
                                 Screen unavailable
                              </option>
                           )}
                           {sources
                              .filter((item) => item.kind === "screen")
                              .map((item) => (
                                 <option key={item.id} value={item.id}>
                                    {item.picker ? "Shared screen" : item.name}
                                 </option>
                              ))}
                        </Select>
                     </Field>
                  </div>
               ) : (
                  <>
                     {shared && (
                        <SharedSource
                           source={shared}
                           selected={shared.id === source?.id}
                           choosing={picking === shared.kind}
                           capturing={active}
                           compact={selectable.length > 0}
                           select={() => void save({ sourceId: shared.id })}
                           choose={(reuse) => choose(shared.kind, shared.id, reuse)}
                           forget={() => forget(shared.kind)}
                        />
                     )}
                     {(!shared || selectable.length > 0) && (
                        <div
                           className="source-list moving-selection"
                           aria-busy={phase === "loading"}
                           style={
                              sourceColor
                                 ? ({
                                      "--accent": sourceColor,
                                      "--selection-background": `color-mix(in srgb, ${sourceColor} 14%, transparent)`,
                                   } as CSSProperties)
                                 : undefined
                           }
                        >
                           <SelectionIndicator value={source?.id ?? ""} identity={preferences.sourceKind} />
                           <MotionList items={selectable} identity={preferences.sourceKind}>
                              {(item) => (
                                 <SidebarTab
                                    tabClassName="source-row"
                                    icon={item.kind === "screen" ? <Monitor size={18} /> : <ApplicationIcon size={18} src={item.appIcon} />}
                                    label={item.name}
                                    selected={item.id === source?.id}
                                    onSelect={() => void save({ sourceId: item.id })}
                                 />
                              )}
                           </MotionList>
                           {phase === "loading" && !sources.length && (
                              <div className="skeleton-reveal" role="status" aria-label="Finding capture sources">
                                 {Array.from({ length: sourceSkeletonRows(preferences.sourceKind) }, (_, row) => (
                                    <div
                                       key={row}
                                       className="sidebar-item source-skeleton"
                                       aria-hidden="true"
                                       style={{ "--source-skeleton-width": `${sourceSkeletonWidths[row % sourceSkeletonWidths.length]}%` } as CSSProperties}
                                    >
                                       <span className="skeleton" />
                                       <span className="skeleton" />
                                    </div>
                                 ))}
                              </div>
                           )}
                           {phase === "error" && (
                              <Button className="wide" onClick={retry}>
                                 <RefreshCw size={16} />
                                 Retry sources
                              </Button>
                           )}
                           {phase === "ready" && kindSources.length === 0 && (
                              <p className="source-empty">
                                 {preferences.sourceKind === "app" ? "Open an application to capture." : "No screens available. Check capture permissions."}
                              </p>
                           )}
                        </div>
                     )}
                  </>
               )}
            </div>
         </div>
      </>
   );
}
