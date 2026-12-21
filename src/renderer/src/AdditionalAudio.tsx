import { useEffect, useState } from "react";
import { WandSparkles, Pencil, Plus, SlidersHorizontal, SlidersVertical, Trash2, Check } from "lucide-react";
import type { AdditionalAudioSource, AppState, GameCandidate, Preferences } from "../../shared/types";
import { audioFilterPresetsFor, createAudioFilter, withGainBoost, type AudioFilterPreset } from "../../shared/audio-filters";
import type { Ask } from "./Dialog";
import { MenuSubmenu } from "./MenuSubmenu";
import { normalizeApplicationLabel } from "../../shared/application-label";
import { api, describeError, reportFeedback } from "./desktop";
import { Button, Select } from "./ui";
import { MenuItem } from "./Menu";
import { setVerticalMixer, useVerticalMixer } from "./useVerticalMixer";
import { DialogPanel } from "./Dialog";
import { MotionList } from "./MotionList";
import { AudioMixerRow } from "./AudioMixerRow";
import { AudioFilters, filterSummary } from "./AudioFilters";
import { ApplicationIcon } from "./ApplicationIcon";
import { DropdownSelect } from "./DropdownSelect";
import { applicationChoiceName, applicationChoices, applicationKey } from "./application-choices";
export function AdditionalAudio({
   preferences,
   captureKind = preferences.sourceKind,
   captureAvailable = true,
   visible,
   issues = {},
   save,
   saveValue,
   nvidiaAudio,
   ask,
}: {
   preferences: Preferences;
   captureKind?: Preferences["sourceKind"] | "waiting" | undefined;
   captureAvailable?: boolean;
   visible: boolean;
   issues?: Record<string, string> | undefined;
   save: (patch: Partial<Preferences> | ((current: Preferences) => Partial<Preferences>)) => Promise<void>;
   saveValue: (value: Preferences) => Promise<AppState | null>;
   nvidiaAudio?: boolean | undefined;
   ask: Ask;
}) {
   const [open, setOpen] = useState(false),
      [editing, setEditing] = useState<string | null>(null),
      [kind, setKind] = useState<AdditionalAudioSource["kind"]>("application"),
      [candidates, setCandidates] = useState<GameCandidate[]>([]),
      [devices, setDevices] = useState<Array<{ id: string; name: string }>>([]),
      [selected, setSelected] = useState(""),
      [loading, setLoading] = useState(false),
      [saving, setSaving] = useState(false),
      [filtering, setFiltering] = useState<string | null>(null),
      [filterFocus, setFilterFocus] = useState<string | null>(null);
   const vertical = useVerticalMixer();
   const existing = preferences.audioSources.find((source) => source.id === editing);
   const filtered = preferences.audioSources.find((source) => source.id === filtering);
   const captureName = captureKind === "screen" ? "Desktop" : captureKind === "app" ? "Application" : "Source audio";
   useEffect(() => {
      if (!open || !visible) return;
      let cancelled = false;
      setLoading(true);
      setSelected("");
      void (async () => {
         if (kind === "source") {
            if (!cancelled) setSelected("source");
         } else if (kind === "application") {
            const items = applicationChoices(await api.games());
            if (!cancelled) {
               setCandidates(items);
               const previous =
                  existing?.kind === kind
                     ? items.find((item) => applicationKey(item) === applicationKey({ id: existing.sourceId, executable: existing.executable }))
                     : undefined;
               setSelected(previous?.id ?? items[0]?.id ?? "");
            }
         } else {
            const items = await api.audioDevices(kind);
            const choices = [{ id: "default", name: "Default" }, ...items.filter((item) => item.id !== "default")];
            if (!cancelled) {
               setDevices(choices);
               setSelected(existing?.kind === kind ? existing.deviceId : "default");
            }
         }
      })()
         .catch((reason) => {
            if (!cancelled) reportFeedback({ kind: "notice", error: true, message: describeError(reason) });
         })
         .finally(() => {
            if (!cancelled) setLoading(false);
         });
      return () => {
         cancelled = true;
      };
   }, [open, kind, visible, editing, existing?.deviceId, existing?.executable, existing?.kind, existing?.sourceId]);
   const update = (id: string, patch: Partial<AdditionalAudioSource> | ((source: AdditionalAudioSource) => Partial<AdditionalAudioSource>)) =>
      save((current) => ({
         audioSources: current.audioSources.map((source) =>
            source.id === id ? { ...source, ...(typeof patch === "function" ? patch(source) : patch) } : source
         ),
      }));
   const openFilters = (id: string) => {
      setFilterFocus(null);
      setFiltering(id);
   };
   const applyPreset = (source: AdditionalAudioSource, preset: AudioFilterPreset) => {
      openFilters(source.id);
      return update(source.id, { filters: preset.kinds.map((kind) => createAudioFilter(kind, crypto.randomUUID())) });
   };
   const boost = (source: AdditionalAudioSource, db: number) => {
      const { filters, selected } = withGainBoost(source.filters, db, crypto.randomUUID());
      setFilterFocus(selected);
      setFiltering(source.id);
      return update(source.id, { volume: 1, muted: false, filters });
   };
   const submit = async () => {
      const app = kind === "application" ? candidates.find((item) => item.id === selected) : undefined,
         device = kind === "input" || kind === "output" ? devices.find((item) => item.id === selected) : undefined;
      if (kind !== "source" && !app && !device) return;
      setSaving(true);
      const item: AdditionalAudioSource = {
         id: existing?.id ?? crypto.randomUUID(),
         name:
            kind === "source"
               ? "Source audio"
               : app
                 ? applicationChoiceName(app)
                 : kind === "input" && device?.id === "default"
                   ? "Microphone"
                   : (device?.name ?? "Audio source"),
         kind,
         sourceId: app?.id ?? "",
         executable: app?.executable ?? "",
         deviceId: device?.id ?? "",
         enabled: existing?.enabled ?? true,
         volume: existing?.volume ?? 1,
         muted: existing?.muted ?? false,
         includeInMaster: existing?.includeInMaster ?? false,
         filters: existing?.filters ?? [],
      };
      try {
         const saved = await saveValue({
            ...preferences,
            audioSources: editing ? preferences.audioSources.map((source) => (source.id === editing ? item : source)) : [...preferences.audioSources, item],
         });
         if (saved) setOpen(false);
      } catch (reason) {
         reportFeedback({ kind: "notice", error: true, message: describeError(reason) });
      } finally {
         setSaving(false);
      }
   };
   const show = (source?: AdditionalAudioSource) => {
      setEditing(source?.id ?? null);
      setKind(source?.kind ?? "application");
      setLoading(true);
      setOpen(true);
   };
   const renderRow = (source: AdditionalAudioSource) => (
      <AudioMixerRow
         visible={visible}
         sourceId={source.id}
         name={source.kind === "source" ? captureName : source.kind === "application" ? normalizeApplicationLabel(source.name) : source.name}
         enabled={source.enabled}
         listenAvailable={(source.kind !== "source" || captureAvailable) && !(source.kind === "input" && source.muted)}
         muted={source.muted}
         volume={source.volume}
         captureLevel={source.kind === "source"}
         issue={issues[source.kind === "source" ? "capture" : source.id]}
         onEnable={(enabled) => update(source.id, { enabled, muted: false })}
         onMute={() => update(source.id, (current) => ({ muted: !current.muted && current.volume > 0, volume: current.volume > 0 ? current.volume : 1 }))}
         onVolume={(volume, restore) => update(source.id, { volume: volume === 0 ? (restore > 0 ? restore : 1) : volume, muted: volume === 0 })}
         onBoost={(db) => boost(source, db)}
         onPreviewVolume={(volume) => api.previewAudio(source.id, { volume, muted: volume === 0 })}
         filters={{
            summary: source.filters.length ? filterSummary(source.filters) : "",
            active: source.filters.some((filter) => filter.enabled),
            onOpen: () => openFilters(source.id),
         }}
         options={
            <>
               <MenuItem onClick={() => show(source)}>
                  <Pencil size={15} />
                  Edit source
               </MenuItem>
               {source.filters.length ? (
                  <MenuItem onClick={() => openFilters(source.id)}>
                     <WandSparkles size={15} />
                     Edit audio filters
                  </MenuItem>
               ) : (
                  <MenuSubmenu label="Add audio filters" icon={<WandSparkles size={15} />}>
                     <MenuItem onClick={() => openFilters(source.id)}>Start from scratch</MenuItem>
                     <div className="menu-separator" role="separator" />
                     {audioFilterPresetsFor(source.kind).map((preset) => (
                        <MenuItem key={preset.label} onClick={() => void applyPreset(source, preset)}>
                           {preset.label}
                        </MenuItem>
                     ))}
                  </MenuSubmenu>
               )}
               <MenuItem separated onClick={() => setVerticalMixer(!vertical)}>
                  {vertical ? <SlidersHorizontal size={15} /> : <SlidersVertical size={15} />}
                  {vertical ? "Horizontal mixer" : "Vertical mixer"}
               </MenuItem>
               <MenuItem danger onClick={() => save((current) => ({ audioSources: current.audioSources.filter((item) => item.id !== source.id) }))}>
                  <Trash2 size={15} />
                  Remove source
               </MenuItem>
            </>
         }
      />
   );
   return (
      <>
         <MotionList
            axis={vertical ? "x" : "y"}
            identity={vertical ? "strips" : "rows"}
            items={preferences.audioSources}
            onReorder={(id, beforeId) =>
               save((current) => {
                  const source = current.audioSources.find((item) => item.id === id);
                  if (!source) return {};
                  const audioSources = current.audioSources.filter((item) => item.id !== id);
                  const index = beforeId === null ? audioSources.length : audioSources.findIndex((item) => item.id === beforeId);
                  audioSources.splice(index < 0 ? audioSources.length : index, 0, source);
                  return { audioSources };
               })
            }
         >
            {renderRow}
         </MotionList>
         {preferences.audioSources.length < 5 && (
            <Button className="audio-add" aria-label="Add audio source" data-tooltip="Add audio source" onClick={() => show()}>
               <Plus size={16} />
            </Button>
         )}
         {filtered && (
            <AudioFilters
               key={filtered.id}
               sourceId={filtered.id}
               captureLevel={filtered.kind === "source"}
               listenable={filtered.enabled && (filtered.kind !== "source" || captureAvailable) && !(filtered.kind === "input" && filtered.muted)}
               name={filtered.kind === "source" ? captureName : filtered.name}
               filters={filtered.filters}
               initialSelected={filterFocus}
               sourceKind={filtered.kind}
               ask={ask}
               nvidia={nvidiaAudio}
               onChange={(filters) => update(filtered.id, { filters })}
               close={() => setFiltering(null)}
            />
         )}
         {open && (
            <DialogPanel title={editing ? "Edit audio source" : "Add audio source"} close={() => setOpen(false)}>
               <div className="audio-source-form">
                  <Select label="Audio source type" value={kind} onChange={(value) => setKind(value as AdditionalAudioSource["kind"])}>
                     <option value="source" disabled={preferences.audioSources.some((source) => source.kind === "source" && source.id !== editing)}>
                        {captureName}
                     </option>
                     <option value="application">Application</option>
                     <option value="input">Input device</option>
                     <option value="output">Output device</option>
                  </Select>
                  <DropdownSelect
                     label="Audio source"
                     value={selected}
                     disabled={loading}
                     onChange={setSelected}
                     options={
                        kind === "source"
                           ? [{ value: "source", label: "Recorded source" }]
                           : [
                                ...(!selected ? [{ value: "", label: loading ? "Loading sources…" : "No sources available", disabled: true }] : []),
                                ...(existing?.kind === kind && kind !== "application" && !devices.some((item) => item.id === existing.deviceId)
                                   ? [{ value: existing.deviceId, label: "Selected device unavailable", disabled: true }]
                                   : []),
                                ...(kind === "application"
                                   ? candidates.map((item) => ({
                                        value: item.id,
                                        label: applicationChoiceName(item),
                                        icon: <ApplicationIcon size={16} src={item.appIcon} />,
                                     }))
                                   : devices.map((item) => ({ value: item.id, label: item.name }))),
                             ]
                     }
                  />
                  <div className="audio-source-actions">
                     <Button onClick={() => setOpen(false)}>Cancel</Button>
                     <Button
                        className="primary"
                        busy={saving}
                        disabled={loading || !selected || ((kind === "input" || kind === "output") && !devices.some((item) => item.id === selected))}
                        onClick={() => void submit()}
                     >
                        {editing ? <Check size={16} /> : <Plus size={16} />}
                        {editing ? "Save source" : "Add source"}
                     </Button>
                  </div>
               </div>
            </DialogPanel>
         )}
      </>
   );
}
