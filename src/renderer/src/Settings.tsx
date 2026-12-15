import {
   AlertCircle,
   AudioLines,
   BrushCleaning,
   CircleDot,
   Layers,
   Share2,
   Zap,
   Bug,
   Check,
   ChevronRight,
   Download,
   Eraser,
   FileArchive,
   FolderOpen,
   FolderTree,
   History,
   Info,
   Keyboard,
   LoaderCircle,
   PanelBottomClose,
   Power,
   Radio,
   RefreshCw,
   RotateCcw,
   ScreenShare,
   SearchX,
   Trash2,
} from "lucide-react";
import { requiresCaptureRestart } from "../../shared/capture-restart";
import { captureRunning, confirmCaptureRestart } from "./capture-restart";
import { ClipLengths } from "./ClipLengths";
import type { ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { filenamePatterns, filenameTemplateError, previewFilename } from "../../shared/filename";
import type { ShortcutAction } from "../../shared/shortcuts";
import { bindingFor, extraClipClashes, formatBinding, shortcutClashes, shortcutConflict, shortcutRegistry } from "../../shared/shortcuts";
import type { AppState, DiscordPresenceLevel, OverlapClips, Preferences, RecorderState } from "../../shared/types";
import type { Run } from "./desktop";
import { api, reportFeedback } from "./desktop";
import type { Ask } from "./Dialog";
import { FolderPicker } from "./FolderPicker";
import { formatTime } from "./format";
import { GameManagement } from "./GameManagement";
import { PaneDivider, usePaneSize } from "./layout";
import { MotionList } from "./MotionList";
import type { NavigationLocation } from "./navigation-history";
import { initialLocation, reportLocation } from "./navigation-history";
import { NotificationSettings } from "./NotificationSettings";
import { overlapDetail } from "./overlap-copy";
import { PresetNumberInput } from "./PresetNumberInput";
import { QualityPresets, RecordingPresets } from "./RecordingPresets";
import { clipLengthWarning, useInstalledMemory } from "./replay-estimate";
import { SelectionIndicator } from "./SelectionIndicator";
import type { SettingGroup, SettingId, SettingSection } from "./settings-catalog";
import { searchSettings, sectionLabel, settingCopy, settingAvailable, settingGroups, settingSections, startWithOSDetail } from "./settings-catalog";
import { Field, FilenameEditor, LastChecked, Toggle } from "./SettingsControls";
import { useSearchHighlight } from "./settings-search-highlight";
import { useSettingsMaintenance } from "./useSettingsMaintenance";
import { ShortcutInput } from "./ShortcutInput";
import { SidebarTab } from "./SidebarTab";
import { Button, Empty, SearchInput, Select } from "./ui";
import { noMatchTitle } from "./empty-flavor";
import { updateAction, updateDownloading, updateDownloadLabel } from "./update-action";
import { useSettingsAutosave } from "./useSettingsAutosave";
import { useDirectionalContent } from "./useDirectionalContent";

const shareSizes = [10, 20, 100];
// 0 stands for Never, since the custom field only takes whole days.
const cleanupChoices = [7, 30, 0];
const discordPresenceDetail: Record<DiscordPresenceLevel, string> = {
   off: "Your rich presence stays untouched.",
   minimal: "Adds AcroClip rich presence to the game you're capturing.",
   full: "Oh wow! you wanna do free advertising for me? Thanks :)",
};
export interface SettingsTarget {
   section: "clips" | "games" | "shortcuts";
   request: number;
}
const sectionOrder = settingSections.map((item) => item.id);
export function Settings({
   state,
   run,
   ask,
   target,
   showShortcuts,
   openCapture,
}: {
   state: Pick<AppState, "preferences" | "pendingPreferences" | "update" | "version" | "platform"> & { captureState: RecorderState["state"] };
   run: Run;
   ask: Ask;
   target: SettingsTarget | null;
   showShortcuts: () => void;
   openCapture: () => void;
}) {
   const layout = useRef<HTMLDivElement>(null);
   const content = useRef<HTMLDivElement>(null);
   const searchInput = useRef<HTMLInputElement>(null);
   const sidebar = usePaneSize(layout, { key: "settings.sidebar", initial: 270, min: 210, max: 400, reserve: 520, axis: "x" });
   const [section, setShownSection] = useState<SettingSection>(
      () => settingSections.find((item) => item.id === initialLocation("settings", "essentials"))?.id ?? "essentials"
   );
   const [query, setQuery] = useState("");
   const [directDesktop, setDirectDesktop] = useState(false);
   useEffect(() => {
      if (state.platform !== "linux") return;
      let gone = false;
      void api
         .recordingCapabilities()
         .then((result) => {
            if (!gone) setDirectDesktop(result.captureBackend === "wayland-direct");
         })
         .catch(() => undefined);
      return () => {
         gone = true;
      };
   }, [state.platform]);
   const directCapture = directDesktop || state.preferences.systemPicker;
   const results = useMemo(
      () =>
         searchSettings(query)
            .map((result) => ({ ...result, items: result.items.filter((id) => settingAvailable(id, { directCapture })) }))
            .filter((result) => result.items.length > 0),
      [query, directCapture]
   );
   const searching = query.trim() !== "";
   const setSection = useCallback((next: SettingSection) => {
      setQuery("");
      setShownSection(next);
   }, []);
   useEffect(() => reportLocation("settings", section), [section]);
   useEffect(() => {
      const restore = (event: Event) => {
         const next = (event as CustomEvent<NavigationLocation>).detail.settings;
         const found = settingSections.find((item) => item.id === next);
         if (found) setSection(found.id);
      };
      window.addEventListener("acroclip-restore-location", restore);
      return () => window.removeEventListener("acroclip-restore-location", restore);
   }, [setSection]);
   useEffect(() => {
      const command = (event: Event) => {
         if ((event as CustomEvent<string>).detail !== "searchSettings") return;
         searchInput.current?.focus();
         searchInput.current?.select();
      };
      window.addEventListener("acroclip-shortcut", command);
      return () => window.removeEventListener("acroclip-shortcut", command);
   }, []);
   useDirectionalContent(content, section, sectionOrder.indexOf(section), true, "", "y");
   const { draft, write: autosave, status, error: saveError, retrying, flush } = useSettingsAutosave(state.preferences, state.pendingPreferences);
   const write = (next: Preferences) => {
      const restarts = captureRunning(state.captureState) && (requiresCaptureRestart(draft, next) || next.collection !== draft.collection);
      if (!restarts) return autosave(next);
      void confirmCaptureRestart(ask).then((agreed) => {
         if (agreed) autosave(next);
      });
   };
   const matched = searching ? new Set(results.flatMap(({ items }) => items)) : null;
   const hitSections = matched
      ? new Set<SettingSection>([
           ...results.map(({ group }) => group.section),
           ...settingGroups.filter((group) => group.items.some((id) => matched.has(id))).map((group) => group.section),
        ])
      : null;
   const shown: { id: string; group: SettingGroup; items: readonly SettingId[] }[] = (
      searching ? results.map(({ group }) => group) : settingGroups.filter((group) => group.section === section)
   ).map((group) => ({ id: group.id, group, items: group.items.filter((id) => settingAvailable(id, { directCapture })) }));
   const collectionFolder = useRef<HTMLDivElement>(null);
   const gameSearch = useRef<HTMLInputElement>(null);
   const handledNavigationRequest = useRef(0);
   const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
   const [collectionHighlighted, setCollectionHighlighted] = useState(false);
   useLayoutEffect(() => {
      if (target && target.request !== handledNavigationRequest.current) setSection(target.section);
   }, [target, setSection]);
   useLayoutEffect(() => {
      if (!target || searching || section !== target.section || target.request === handledNavigationRequest.current) return;
      const element = target.section === "clips" ? collectionFolder.current : target.section === "games" ? gameSearch.current : null;
      if (!element) return;
      handledNavigationRequest.current = target.request;
      element.scrollIntoView({ block: "center" });
      const button = target.section === "clips" ? element.querySelector<HTMLButtonElement>("button[data-choose-folder]") : null;
      (button && !button.disabled ? button : element).focus({ preventScroll: true });
      clearTimeout(highlightTimer.current);
      setCollectionHighlighted(target.section === "clips");
      highlightTimer.current = setTimeout(() => setCollectionHighlighted(false), 1600);
   }, [target, section, searching]);
   useEffect(() => () => clearTimeout(highlightTimer.current), []);
   const mac = state.platform === "darwin";
   const inlineClash = shown.some(({ items }) => items.some((id) => id.startsWith("shortcut:") || id === "clip")) && shortcutConflict(draft, mac) !== null;
   const memoryBytes = useInstalledMemory();
   const lengthWarning = clipLengthWarning(draft, memoryBytes);
   const filenamePattern = draft.filenamePreset === "custom" ? draft.filenameTemplate : filenamePatterns[draft.filenamePreset];
   const filenameError = filenameTemplateError(filenamePattern);
   useEffect(() => {
      if (saveError && !retrying && !filenameError && !inlineClash)
         reportFeedback({ kind: "notice", error: true, message: `Settings not saved. ${saveError}` });
   }, [saveError, retrying, filenameError, inlineClash]);
   const change = <K extends keyof Preferences>(key: K, value: Preferences[K]) => write({ ...draft, [key]: value });
   const chooseFolder = async () => {
      await run(async () => {
         const path = await api.chooseFolder();
         if (path) change("collection", path);
      });
   };
   const { exporting, exportLogs, maintaining, resetSettings, clearCache, clearHistory, factoryReset } = useSettingsMaintenance(run, ask, flush);
   const update = updateAction(state.update);
   const downloading = updateDownloading(state.update);
   const shortcutRow = (id: ShortcutAction) => {
      const item = shortcutRegistry.find((entry) => entry.id === id)!;
      const clashes = shortcutClashes(draft, id, mac);
      return (
         <Field
            icon={Keyboard}
            label={item.label}
            className={clashes.length ? "shortcut-clash" : ""}
            {...(clashes.length ? { detail: `Also used by ${clashes.join(" and ")}` } : {})}
         >
            <ShortcutInput
               clash={clashes.length > 0}
               global={item.scope === "global"}
               label={id === "saveClip" ? "Clip shortcut" : `${item.label} shortcut`}
               value={bindingFor(draft, id)}
               onChange={(value) => (id === "saveClip" ? change("shortcut", value) : change("shortcuts", { ...draft.shortcuts, [id]: value }))}
            />
         </Field>
      );
   };
   const clipDetail = () => {
      const clashes = shortcutClashes(draft, "saveClip", mac);
      if (clashes.length) return `The shortcut is also used by ${clashes.join(" and ")}.`;
      const length = formatTime(draft.clipSeconds);
      return draft.shortcut
         ? `Press ${formatBinding(draft.shortcut, mac)} in any app to save the last ${length}.`
         : `Set a shortcut to save the last ${length} from any app.`;
   };
   const setting = (id: SettingId): ReactNode => {
      if (id.startsWith("shortcut:")) return shortcutRow(id.slice("shortcut:".length) as ShortcutAction);
      switch (id as Exclude<SettingId, `shortcut:${string}`>) {
         case "clip":
            return (
               <ClipLengths
                  draft={draft}
                  write={write}
                  detail={clipDetail()}
                  clash={(index) => (index ? extraClipClashes(draft, index - 1, mac) : shortcutClashes(draft, "saveClip", mac))}
                  warning={lengthWarning}
               />
            );
         case "overlap":
            return (
               <Field icon={Layers} label={settingCopy.overlap.label} detail={overlapDetail(draft.overlapClips, draft.clipSeconds)}>
                  <Select label={settingCopy.overlap.label} value={draft.overlapClips} onChange={(value) => change("overlapClips", value as OverlapClips)}>
                     <option value="keep">Save normally</option>
                     <option value="trim">Save what's new</option>
                     <option value="merge">Extend previous clip</option>
                  </Select>
               </Field>
            );
         case "quality":
            return (
               <div className="settings-quality">
                  <RecordingPresets compact value={draft} onChange={write} />
               </div>
            );
         case "qualityPreset":
            return (
               <div className="settings-quality">
                  <QualityPresets value={draft} onChange={write} />
               </div>
            );
         case "sources":
            return (
               <Field icon={AudioLines} label={settingCopy.sources.label} detail={settingCopy.sources.detail}>
                  <Button onClick={openCapture}>
                     Open
                     <ChevronRight size={15} aria-hidden="true" />
                  </Button>
               </Field>
            );
         case "systemPicker":
            return (
               <Toggle
                  icon={ScreenShare}
                  label={settingCopy.systemPicker.label}
                  detail={settingCopy.systemPicker.detail}
                  checked={draft.systemPicker}
                  onChange={(value) => change("systemPicker", value)}
               />
            );
         case "autoRecord":
            return (
               <Toggle
                  icon={CircleDot}
                  label={settingCopy.autoRecord.label}
                  detail={settingCopy.autoRecord.detail}
                  checked={draft.autoRecord}
                  onChange={(value) => change("autoRecord", value)}
               />
            );
         case "games":
            return <GameManagement preferences={draft} searchRef={gameSearch} change={(customGames) => write({ ...draft, customGames })} />;
         case "folder":
            return (
               <FolderPicker
                  path={draft.collection}
                  ref={collectionFolder}
                  className="settings-surface"
                  navigationHighlighted={collectionHighlighted}
                  onChoose={() => void chooseFolder()}
                  revealDisabled={draft.collection !== state.preferences.collection}
                  onReveal={() => void run(() => api.reveal(state.preferences.collection))}
               />
            );
         case "grouping":
            return (
               <Toggle
                  icon={FolderTree}
                  label={settingCopy.grouping.label}
                  detail={settingCopy.grouping.detail}
                  checked={draft.folderLayout === "application"}
                  onChange={(enabled) => change("folderLayout", enabled ? "application" : "flat")}
               />
            );
         case "filename":
            return (
               <fieldset className="settings-surface settings-filename-row">
                  <FilenameEditor
                     preset={draft.filenamePreset}
                     value={filenamePattern}
                     onChange={(value) => write({ ...draft, filenamePreset: "custom", filenameTemplate: value })}
                     onPreset={(preset) =>
                        write({
                           ...draft,
                           filenamePreset: preset,
                           filenameTemplate:
                              preset === "custom"
                                 ? draft.filenamePreset === "custom"
                                    ? draft.filenameTemplate
                                    : filenamePatterns[draft.filenamePreset]
                                 : filenamePatterns[preset],
                        })
                     }
                  />
                  {!filenameError && (
                     <div className="filename-preview">
                        <span>Example</span>
                        <code>{previewFilename(draft, "Desktop", new Date(2026, 9, 8, 19, 42, 10))}</code>
                     </div>
                  )}
               </fieldset>
            );
         case "shareSize":
            return (
               <Field icon={Share2} label={settingCopy.shareSize.label} detail={settingCopy.shareSize.detail}>
                  <PresetNumberInput
                     label={settingCopy.shareSize.label}
                     inputLabel="Shareable size in MB"
                     presets={shareSizes}
                     presetLabel={(size) => `${size} MB`}
                     min={1}
                     max={2000}
                     value={draft.shareSizeMB}
                     unit="MB"
                     onValueChange={(value) => change("shareSizeMB", value)}
                  />
               </Field>
            );
         case "cleanup":
            return (
               <Field icon={BrushCleaning} label={settingCopy.cleanup.label} detail={settingCopy.cleanup.detail}>
                  <PresetNumberInput
                     label={settingCopy.cleanup.label}
                     inputLabel="Days before cleanup"
                     presets={cleanupChoices}
                     presetLabel={(days) => (days ? `${days} days` : "Never")}
                     min={1}
                     max={3650}
                     value={draft.cleanupDays ?? 0}
                     unit="days"
                     onValueChange={(days) => change("cleanupDays", days || null)}
                  />
               </Field>
            );
         case "autoShare":
            return (
               <Toggle
                  icon={Zap}
                  label={settingCopy.autoShare.label}
                  detail={settingCopy.autoShare.detail}
                  checked={draft.autoShare}
                  onChange={(value) => change("autoShare", value)}
               />
            );
         case "discord":
            return (
               <Field icon={Radio} label={settingCopy.discord.label} detail={discordPresenceDetail[draft.discordPresence]}>
                  <Select
                     label={settingCopy.discord.label}
                     value={draft.discordPresence}
                     onChange={(value) => change("discordPresence", value as DiscordPresenceLevel)}
                  >
                     <option value="off">Off</option>
                     <option value="minimal">Minimal</option>
                     <option value="full">Full</option>
                  </Select>
               </Field>
            );
         case "notifications":
            return <NotificationSettings value={draft} onChange={(key, enabled) => change(key, enabled)} />;
         case "startWithOS":
            return (
               <Toggle
                  icon={Power}
                  label={settingCopy.startWithOS.label}
                  detail={startWithOSDetail(state.platform)}
                  checked={draft.startWithOS}
                  onChange={(value) => change("startWithOS", value)}
               />
            );
         case "startInTray":
            return (
               <Toggle
                  icon={PanelBottomClose}
                  label={settingCopy.startInTray.label}
                  detail={settingCopy.startInTray.detail}
                  checked={draft.startInTray}
                  disabled={!draft.startWithOS}
                  onChange={(value) => change("startInTray", value)}
               />
            );
         case "updates":
            return (
               <>
                  <Toggle
                     icon={RefreshCw}
                     label="Check for updates automatically"
                     checked={draft.updateCheck}
                     onChange={(updateCheck) => change("updateCheck", updateCheck)}
                  />
                  <Field
                     className="update-panel"
                     icon={Info}
                     label={`AcroClip ${state.version}`}
                     detail={
                        state.update.state === "idle" && state.update.lastChecked ? (
                           <LastChecked timestamp={state.update.lastChecked} />
                        ) : (
                           state.update.message || "Not checked yet"
                        )
                     }
                  >
                     {update ? (
                        <Button className="primary" onClick={() => void run(() => api[update.method]())}>
                           {update.method === "revealUpdate" ? <FolderOpen size={16} /> : <Download size={16} />}
                           {update.label}
                        </Button>
                     ) : (
                        <Button
                           busy={state.update.state === "checking" || downloading}
                           busyIndicator="content"
                           onClick={() => void run(() => api.checkUpdate())}
                        >
                           <RefreshCw size={15} className={state.update.state === "checking" ? "spin" : undefined} />
                           {downloading ? updateDownloadLabel(state.update) : "Check for updates"}
                        </Button>
                     )}
                  </Field>
               </>
            );
         case "reportBug":
            return (
               <Field icon={Bug} label={settingCopy.reportBug.label} detail={settingCopy.reportBug.detail}>
                  <Button busy={exporting === "report"} disabled={!!exporting} onClick={() => exportLogs("report")}>
                     Open report
                  </Button>
               </Field>
            );
         case "exportLogs":
            return (
               <Field icon={FileArchive} label={settingCopy.exportLogs.label} detail={settingCopy.exportLogs.detail}>
                  <Button busy={exporting === "export"} disabled={!!exporting} onClick={() => exportLogs("export")}>
                     Export
                  </Button>
               </Field>
            );
         case "resetSettings":
            return (
               <Field icon={RotateCcw} label={settingCopy.resetSettings.label} detail={settingCopy.resetSettings.detail}>
                  <Button className="danger" busy={maintaining === "settings"} disabled={!!maintaining} onClick={resetSettings}>
                     Reset settings
                  </Button>
               </Field>
            );
         case "clearCache":
            return (
               <Field icon={Eraser} label={settingCopy.clearCache.label} detail={settingCopy.clearCache.detail}>
                  <Button className="danger" busy={maintaining === "cache"} disabled={!!maintaining} onClick={clearCache}>
                     Clear cache
                  </Button>
               </Field>
            );
         case "clearHistory":
            return (
               <Field icon={History} label={settingCopy.clearHistory.label} detail={settingCopy.clearHistory.detail}>
                  <Button className="danger" busy={maintaining === "history"} disabled={!!maintaining} onClick={clearHistory}>
                     Clear history
                  </Button>
               </Field>
            );
         case "factoryReset":
            return (
               <Field icon={Trash2} label={settingCopy.factoryReset.label} detail={settingCopy.factoryReset.detail}>
                  <Button className="danger" busy={maintaining === "factory"} disabled={!!maintaining} onClick={factoryReset}>
                     Reset…
                  </Button>
               </Field>
            );
         case "shortcutSheet":
            return (
               <Field
                  icon={Keyboard}
                  label={settingCopy.shortcutSheet.label}
                  detail={`Every shortcut on one screen. Press ${formatBinding(bindingFor(draft, "shortcutHelp"), mac)} to open it from anywhere.`}
               >
                  <Button onClick={showShortcuts}>Show all</Button>
               </Field>
            );
      }
   };
   const group = ({ group, items }: { group: SettingGroup; items: readonly SettingId[] }) => {
      const title = searching ? [sectionLabel(group.section), group.title].filter(Boolean).join(" · ") : group.title;
      const more = searching ? group.section : group.more;
      return (
         <section className={`settings-group${group.danger ? " settings-danger" : ""}`} key={group.id}>
            {(title || more) && (
               <div className="settings-group-heading">
                  {title && <h2>{title}</h2>}
                  {more && (
                     <button type="button" className="settings-more" onClick={() => setSection(more)}>
                        {searching ? `Open ${sectionLabel(more)}` : `More in ${sectionLabel(more)}`}
                        <ChevronRight size={14} aria-hidden="true" />
                     </button>
                  )}
               </div>
            )}
            {group.detail && <p className="section-description">{group.detail}</p>}
            {items.map((id) => (
               <div className="settings-item" key={id} data-setting={id} data-unmatched={(matched && !matched.has(id)) || undefined}>
                  {setting(id)}
               </div>
            ))}
         </section>
      );
   };
   useSearchHighlight(content, query);
   const title = searching ? "Search" : sectionLabel(section);
   return (
      <div className="settings-page" ref={layout}>
         <aside className="settings-sidebar" style={{ width: sidebar.size }}>
            <div className="settings-sidebar-heading">
               <SearchInput
                  label="Search settings"
                  className="settings-search"
                  value={query}
                  onChange={setQuery}
                  inputRef={searchInput}
                  onKeyDown={(event) => {
                     if (event.key === "Escape" && query) {
                        event.preventDefault();
                        setQuery("");
                     } else if (event.key === "Enter" && searching) {
                        event.preventDefault();
                        content.current
                           ?.querySelector<HTMLElement>(".settings-item:not([data-unmatched]) :is(input, button, [tabindex='0']):not(:disabled)")
                           ?.focus();
                     }
                  }}
               />
            </div>
            <div className="settings-nav moving-selection">
               <SelectionIndicator value={searching ? "search" : section} />
               <MotionList items={settingSections}>
                  {(item) => (
                     <SidebarTab
                        key={item.id}
                        icon={<item.icon size={17} />}
                        label={item.label}
                        selection="page"
                        selected={!searching && section === item.id}
                        rowAttributes={{ "data-search-miss": (hitSections && !hitSections.has(item.id)) || undefined }}
                        onSelect={() => setSection(item.id)}
                     />
                  )}
               </MotionList>
            </div>
            <div className="settings-sidebar-bottom">
               <span>AcroClip {state.version}</span>
               <span
                  role="status"
                  aria-label={
                     status === "saving" ? "Saving settings" : status === "saved" ? "Settings saved" : status === "error" ? "Settings not saved" : undefined
                  }
               >
                  {status === "saving" ? (
                     <LoaderCircle size={17} className="spin" />
                  ) : status === "saved" ? (
                     <Check size={17} />
                  ) : status === "error" ? (
                     <AlertCircle size={17} />
                  ) : null}
               </span>
            </div>
         </aside>
         <PaneDivider label="Settings sidebar width" pane={sidebar} />
         <div className="settings-main" key={section} ref={content}>
            <div className="settings-scroll">
               <header className="settings-heading">
                  <h1>{title}</h1>
               </header>
               <div className="settings-body">
                  {searching && !results.length && (
                     <Empty
                        floating
                        icon={<SearchX size={38} />}
                        title={noMatchTitle(query.trim())}
                        detail="Search looks at setting names, their choices and descriptions."
                     />
                  )}
                  <MotionList items={shown} identity={section}>
                     {group}
                  </MotionList>
               </div>
            </div>
         </div>
      </div>
   );
}
