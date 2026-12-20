import { ArrowDown, ArrowUp, AudioWaveform, Info, Mic, MoreHorizontal, Plus, Power, PowerOff, SlidersHorizontal, Trash2, WandSparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
   audioFilterDefinitions,
   audioFilterKinds,
   createAudioFilter,
   maxAudioFilters,
   simpleAudioFilterSettings,
   simpleCoversAudioFilter,
   updateSimpleSetting,
   voiceCleanupKinds,
   type AudioFilter,
   type AudioFilterChoice,
   type AudioFilterDefinition,
   type AudioFilterKind,
   type AudioFilterView,
} from "../../shared/audio-filters";
import { DialogPanel } from "./Dialog";
import { MotionList } from "./MotionList";
import { SidebarTab } from "./SidebarTab";
import { Slider } from "./Slider";
import { Button, ContextHeader, Empty, Segmented } from "./ui";
import { Menu, MenuItem, type ContextMenuRequest } from "./Menu";
import { useDirectionalContent } from "./useDirectionalContent";
import { FilterMonitor, tapPeak, useTapStore } from "./FilterMonitor";

export function filterSummary(filters: readonly AudioFilter[]): string {
   const active = filters.filter((filter) => filter.enabled);
   if (!filters.length) return "No filters";
   if (!active.length) return `${filters.length} ${filters.length === 1 ? "filter" : "filters"} off`;
   return active.map((filter) => audioFilterDefinitions[filter.kind].label).join(", ");
}

const views: { value: AudioFilterView; label: string }[] = [
   { value: "simple", label: "Simple" },
   { value: "advanced", label: "Advanced" },
];

export function AudioFilters({
   sourceId,
   captureLevel,
   listenable,
   name,
   filters,
   voice,
   nvidia,
   onChange,
   close,
}: {
   sourceId: string;
   captureLevel: boolean;
   listenable: boolean;
   name: string;
   filters: AudioFilter[];
   voice: boolean;
   // Whether NVIDIA's Audio Effects runtime is installed, which the NVIDIA engine needs.
   nvidia: boolean | undefined;
   onChange: (filters: AudioFilter[]) => Promise<void>;
   close: () => void;
}) {
   const [chain, setChain] = useState(filters);
   const [selectedId, setSelectedId] = useState<string | null>(filters[0]?.id ?? null);
   const [contextMenu, setContextMenu] = useState<(ContextMenuRequest & { id: string }) | null>(null);
   const latest = useRef(chain);
   latest.current = chain;
   const body = useRef<HTMLDivElement>(null);
   const settings = useRef<HTMLDivElement>(null);
   const controls = useRef<HTMLDivElement>(null);
   const stored = JSON.stringify(filters);
   useEffect(() => {
      setChain(JSON.parse(stored) as AudioFilter[]);
   }, [stored]);
   const selected = chain.find((filter) => filter.id === selectedId) ?? chain[0];
   const commit = (next: AudioFilter[]) => {
      setChain(next);
      latest.current = next;
      onChange(next).catch(() => setChain(JSON.parse(stored) as AudioFilter[]));
   };
   const change = (id: string, patch: Partial<AudioFilter> | ((filter: AudioFilter) => Partial<AudioFilter>)) =>
      latest.current.map((filter) => (filter.id === id ? { ...filter, ...(typeof patch === "function" ? patch(filter) : patch) } : filter));
   const setting = (id: string, key: string, value: number | string) => change(id, (filter) => ({ settings: { ...filter.settings, [key]: value } }));
   const remove = (id: string) => {
      const index = latest.current.findIndex((item) => item.id === id);
      const next = latest.current.filter((item) => item.id !== id);
      commit(next);
      const neighbour = next[Math.min(index, next.length - 1)];
      setSelectedId(neighbour?.id ?? null);
      requestAnimationFrame(() =>
         (
            body.current?.querySelector<HTMLElement>(neighbour ? `[data-filter-select="${neighbour.id}"]` : ".audio-filter-add > .icon-button") ??
            body.current?.querySelector<HTMLElement>(".audio-filter-add > .icon-button")
         )?.focus()
      );
   };
   const add = (...kinds: AudioFilterKind[]) => {
      const added = kinds.map((kind) => createAudioFilter(kind, crypto.randomUUID()));
      commit([...latest.current, ...added].slice(0, maxAudioFilters));
      if (added[0]) setSelectedId(added[0].id);
   };
   const missingVoiceKinds = voiceCleanupKinds.filter((kind) => !chain.some((filter) => filter.kind === kind));
   const voiceCleanup =
      voice && missingVoiceKinds.length && chain.length + missingVoiceKinds.length <= maxAudioFilters ? () => add(...missingVoiceKinds) : undefined;
   const move = (id: string, by: -1 | 1) => {
      const index = latest.current.findIndex((item) => item.id === id);
      const target = index + by;
      if (index < 0 || target < 0 || target >= latest.current.length) return;
      const next = [...latest.current];
      [next[index], next[target]] = [next[target]!, next[index]!];
      commit(next);
   };
   const parameterRow = (filter: AudioFilter, definition: AudioFilterDefinition, key: string, label: string | undefined, simple: boolean) => {
      const parameter = definition.parameters.find((item) => item.key === key)!;
      const shown = label ?? parameter.label;
      const write = (value: number) =>
         change(filter.id, (current) => ({
            settings: simple ? updateSimpleSetting(current.kind, current.settings, key, value) : { ...current.settings, [key]: value },
         }));
      return (
         <div key={`${filter.id}:${key}`} className="audio-filter-parameter">
            <span aria-hidden="true">{shown}</span>
            <Slider
               aria-label={shown === definition.label ? definition.label : `${definition.label} ${shown.toLowerCase()}`}
               min={parameter.min}
               max={parameter.max}
               step={parameter.step}
               value={Number(filter.settings[key] ?? parameter.default)}
               defaultValue={parameter.default}
               numeric
               unit={parameter.unit}
               displayScale={parameter.displayScale ?? 1}
               onValueChange={(value) => setChain(write(value))}
               onCommit={(value) => {
                  // Sliders also commit on unrelated key releases such as Tab.
                  const next = write(value);
                  if (JSON.stringify(next) !== stored) commit(next);
               }}
            />
         </div>
      );
   };
   const definition = selected ? audioFilterDefinitions[selected.kind] : null;
   const offered = (choice: AudioFilterChoice) => choice.values.filter((item) => !item.requires || nvidia);
   // A value this PC can't run shows as what the recorder runs instead, the first offered one.
   const chosen = (owner: AudioFilterDefinition, filter: AudioFilter, key: string) => {
      const choice = owner.choices!.find((item) => item.key === key)!;
      const values = offered(choice);
      return String(values.find((item) => item.value === filter.settings[key])?.value ?? values[0]!.value);
   };
   const about = definition ? [definition.detail, definition.simple?.hint].filter(Boolean).join(" ") : "";
   const selectedIndex = selected ? chain.indexOf(selected) : -1;
   useDirectionalContent(settings, selected?.id ?? "", selectedIndex, true, "", "y");
   const taps = useTapStore(chain.map((filter) => filter.id));
   const chainKey = chain.map((filter) => `${filter.id}:${filter.enabled}`).join(",");
   // A filter counts as acting while what leaves it is clearly quieter than what reached it.
   useEffect(() => {
      let frame = 0;
      const tick = () => {
         const now = performance.now();
         latest.current.forEach((filter, index) => {
            const next = latest.current[index + 1];
            const row = body.current?.querySelector<HTMLElement>(`[data-filter-row="${filter.id}"]`);
            if (!row) return;
            const acting = filter.enabled && next !== undefined && tapPeak(taps, filter.id, now) - tapPeak(taps, next.id, now) > 3;
            if ((row.dataset["acting"] === "true") !== acting) row.dataset["acting"] = String(acting);
         });
         frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(frame);
   }, [taps, chainKey]);
   const view = selected?.view ?? "simple";
   useDirectionalContent(
      controls,
      view,
      views.findIndex((item) => item.value === view),
      true,
      selected?.id ?? "",
      "x"
   );
   return (
      <DialogPanel
         title={`${name} filters`}
         titleHidden
         close={close}
         className="dialog-panel audio-filters-panel"
         below={
            selected && definition
               ? {
                    className: "filter-monitor-card",
                    content: (
                       <FilterMonitor
                          store={taps}
                          input={selected.id}
                          output={chain[selectedIndex + 1]?.id}
                          bypassed={!selected.enabled}
                          sourceId={sourceId}
                          name={name}
                          label={definition.label}
                          listenable={listenable}
                          captureLevel={captureLevel}
                          markers={(definition.meter ?? []).map((key) => ({
                             label: definition.parameters.find((parameter) => parameter.key === key)?.label ?? key,
                             db: Number(selected.settings[key]),
                          }))}
                       />
                    ),
                 }
               : undefined
         }
      >
         <div className="audio-filters" ref={body}>
            <div className="audio-filters-list">
               <ContextHeader className="audio-filters-heading" title={name} icon={<WandSparkles size={17} />} />
               <MotionList
                  items={chain}
                  onReorder={(id, beforeId) => {
                     const moved = latest.current.find((item) => item.id === id);
                     if (!moved) return;
                     const next = latest.current.filter((item) => item.id !== id);
                     const index = beforeId === null ? next.length : next.findIndex((item) => item.id === beforeId);
                     next.splice(index < 0 ? next.length : index, 0, moved);
                     commit(next);
                  }}
               >
                  {(filter) => {
                     const label = audioFilterDefinitions[filter.kind].label;
                     const selectedRow = filter.id === selected?.id;
                     const index = chain.indexOf(filter);
                     const toggle = () => commit(change(filter.id, { enabled: !filter.enabled }));
                     return (
                        <SidebarTab
                           className="audio-filter"
                           rowAttributes={{
                              "data-disabled": !filter.enabled || undefined,
                              "data-filter-row": filter.id,
                              onContextMenu: (event) => {
                                 event.preventDefault();
                                 setContextMenu({
                                    id: filter.id,
                                    left: event.clientX,
                                    top: event.clientY,
                                    restoreFocus: event.currentTarget.querySelector("button") ?? event.currentTarget,
                                 });
                              },
                           }}
                           tabAttributes={{ "data-filter-select": filter.id, "aria-description": filter.enabled ? undefined : "Off" }}
                           icon={<AudioWaveform size={16} aria-hidden="true" />}
                           label={label}
                           selected={selectedRow}
                           onSelect={() => setSelectedId(filter.id)}
                           visibility={{ on: filter.enabled, label, onToggle: toggle }}
                           actions={
                              <Menu
                                 className="audio-filter-actions"
                                 label={`Actions for ${label}`}
                                 trigger={<MoreHorizontal size={14} />}
                                 contextRequest={contextMenu?.id === filter.id ? contextMenu : undefined}
                                 onContextClose={() => setContextMenu((current) => (current?.id === filter.id ? null : current))}
                              >
                                 <MenuItem onClick={toggle}>
                                    {filter.enabled ? <PowerOff size={14} /> : <Power size={14} />}
                                    {filter.enabled ? "Turn off" : "Turn on"}
                                 </MenuItem>
                                 <div className="menu-separator" role="separator" />
                                 <MenuItem disabled={index <= 0} onClick={() => move(filter.id, -1)}>
                                    <ArrowUp size={14} />
                                    Move earlier
                                 </MenuItem>
                                 <MenuItem disabled={index >= chain.length - 1} onClick={() => move(filter.id, 1)}>
                                    <ArrowDown size={14} />
                                    Move later
                                 </MenuItem>
                                 <MenuItem danger onClick={() => remove(filter.id)}>
                                    <Trash2 size={14} />
                                    Remove filter
                                 </MenuItem>
                              </Menu>
                           }
                        />
                     );
                  }}
               </MotionList>
               {chain.length < maxAudioFilters && (
                  <Menu
                     className="audio-filter-add"
                     label="Add filter"
                     trigger={
                        <>
                           <Plus size={14} />
                           Add filter
                        </>
                     }
                  >
                     {voiceCleanup && (
                        <>
                           <MenuItem onClick={voiceCleanup}>Voice cleanup</MenuItem>
                           <div className="menu-separator" role="separator" />
                        </>
                     )}
                     {audioFilterKinds.map((kind) => (
                        <MenuItem key={kind} onClick={() => add(kind)}>
                           {audioFilterDefinitions[kind].label}
                        </MenuItem>
                     ))}
                  </Menu>
               )}
            </div>
            <div className="audio-filter-settings" ref={settings}>
               {selected && definition ? (
                  <>
                     <div className="audio-filter-settings-header">
                        <h3>{definition.label}</h3>
                        <span className="audio-filter-info" role="img" tabIndex={0} aria-label={about} data-tooltip={about}>
                           <Info size={14} />
                        </span>
                        {definition.simple && (
                           <Segmented
                              compact
                              label={`${definition.label} controls`}
                              value={selected.view}
                              values={views}
                              onChange={(view) => commit(change(selected.id, { view }))}
                           />
                        )}
                     </div>
                     <div className="audio-filter-controls" ref={controls} data-disabled={!selected.enabled || undefined}>
                        {definition.simple && selected.view === "simple" ? (
                           <>
                              {definition.simple.controls.map((control) =>
                                 control.steps ? (
                                    <div key={`${selected.id}:${control.key}`} className="audio-filter-parameter">
                                       <span>{control.label}</span>
                                       <Segmented
                                          label={`${definition.label} ${control.label?.toLowerCase()}`}
                                          value={String(control.steps.find((step) => step.value === selected.settings[control.key])?.value ?? "")}
                                          values={control.steps.map((step) => ({ value: String(step.value), label: step.label }))}
                                          onChange={(value) =>
                                             commit(
                                                change(selected.id, (current) => ({
                                                   settings: updateSimpleSetting(current.kind, current.settings, control.key, Number(value)),
                                                }))
                                             )
                                          }
                                       />
                                    </div>
                                 ) : (
                                    parameterRow(selected, definition, control.key, control.label, true)
                                 )
                              )}
                              {!simpleCoversAudioFilter(selected.kind, selected.settings) && (
                                 <div className="audio-filter-custom">
                                    <span>Some advanced settings are changed and still apply.</span>
                                    <Button
                                       className="quiet"
                                       onClick={() =>
                                          commit(change(selected.id, (current) => ({ settings: simpleAudioFilterSettings(current.kind, current.settings) })))
                                       }
                                    >
                                       Reset them
                                    </Button>
                                 </div>
                              )}
                           </>
                        ) : (
                           <>
                              {definition.parameters.map((parameter) => parameterRow(selected, definition, parameter.key, undefined, false))}
                              {definition.choices?.map((choice) => {
                                 const values = offered(choice);
                                 if (values.length < 2 || (choice.when && chosen(definition, selected, choice.when.key) !== choice.when.value)) return null;
                                 return (
                                    <div key={`${selected.id}:${choice.key}`} className="audio-filter-parameter">
                                       <span>{choice.label}</span>
                                       <Segmented
                                          label={`${definition.label} ${choice.label.toLowerCase()}`}
                                          value={chosen(definition, selected, choice.key)}
                                          values={values.map(({ value, label }) => ({ value, label }))}
                                          onChange={(value) => commit(setting(selected.id, choice.key, value))}
                                       />
                                    </div>
                                 );
                              })}
                           </>
                        )}
                        {!definition.parameters.length && !definition.choices?.length && (
                           <Empty icon={<SlidersHorizontal size={30} />} title="Nothing to tune" detail={`${definition.detail} It works as soon as it's on.`} />
                        )}
                     </div>
                  </>
               ) : (
                  <Empty icon={<WandSparkles size={30} />} title="Add a filter to get started" detail="Filters change this source as it's captured.">
                     {voiceCleanup && (
                        <Button className="primary" onClick={voiceCleanup}>
                           <Mic size={15} />
                           Add voice cleanup
                        </Button>
                     )}
                  </Empty>
               )}
            </div>
         </div>
      </DialogPanel>
   );
}
