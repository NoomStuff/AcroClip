import { useEffect, useState } from "react";
import { Check, Cpu, Layers, Monitor, Gauge, MemoryStick, SlidersHorizontal } from "lucide-react";
import type { Preferences, RecordingCapabilities } from "../../shared/types";
import { applyRecordingPreset } from "../../shared/recording-presets";
import { automaticReplayMemoryMB, memoryLabel, replayMemoryChoicesFor } from "../../shared/replay-memory";
import { replayEstimate } from "./replay-estimate";
import { durationText } from "./TimeInput";
import { api } from "./desktop";
import { Select } from "./ui";
import { PresetNumberInput } from "./PresetNumberInput";
import { Field, Toggle } from "./SettingsControls";
import { Slider } from "./Slider";
/** Checked by the aria state of the choice it sits in. */
export function ChoiceDot() {
   return (
      <span className="choice-dot" aria-hidden="true">
         <Check size={12} strokeWidth={3} />
      </span>
   );
}
export function HardwareHint() {
   return (
      <span className="quality-hardware-hint" role="img" aria-label="Suggested for your hardware" data-tooltip="Suggested for your hardware">
         <Cpu size={14} aria-hidden="true" />
      </span>
   );
}
function QualityPicker({
   value,
   onChange,
   recommended,
}: {
   value: Preferences["quality"];
   onChange: (value: Preferences["quality"]) => void;
   recommended?: "low" | "standard";
}) {
   return (
      <div className="quality-options">
         {(
            [
               { value: "low", title: "Low", detail: "720p · 30 fps" },
               { value: "standard", title: "Standard", detail: "1080p · 60 fps" },
               { value: "high", title: "High", detail: "Source · 60 fps" },
               { value: "custom", title: "Custom", detail: "" },
            ] as const
         ).map((item) => (
            <button key={item.value} className="quality-option" onClick={() => onChange(item.value)} aria-pressed={value === item.value}>
               <strong>
                  {item.title}
                  {item.value === recommended && <HardwareHint />}
               </strong>
               <ChoiceDot />
               {item.detail && <span>{item.detail}</span>}
            </button>
         ))}
      </div>
   );
}
function compressionLevel(cq: number): string {
   if (cq <= 16) return "Near lossless";
   if (cq <= 21) return "High detail";
   if (cq <= 25) return "Balanced";
   if (cq <= 30) return "Compact";
   return "Smallest";
}
function replayMemoryDetail(value: Preferences, memoryBytes: number | undefined): string {
   const base = "Holds recent footage for clips.";
   if (!memoryBytes) return base;
   const estimate = replayEstimate(value, memoryBytes);
   return `${base} Keeps full quality up to about ${durationText(estimate.fullQualitySeconds)} at this quality.`;
}
const frameRates = [24, 30, 60];
function CustomQualityControls({
   value,
   onChange,
   memoryBytes,
}: {
   value: Preferences;
   onChange: (patch: Partial<Preferences>) => void;
   memoryBytes: number | undefined;
}) {
   const choices = memoryBytes ? replayMemoryChoicesFor(memoryBytes) : [];
   if (value.replayMemoryMB !== 0 && !choices.includes(value.replayMemoryMB)) choices.push(value.replayMemoryMB);
   choices.sort((a, b) => a - b);
   return (
      <>
         <Field icon={Monitor} label="Resolution limit" detail="Screens scale to this limit. Apps keep their original size.">
            <Select label="Resolution limit" value={String(value.resolutionLimit)} onChange={(limit) => onChange({ resolutionLimit: Number(limit) })}>
               {[720, 1080, 1440, 2160].map((limit) => (
                  <option key={limit} value={limit}>
                     {limit === 2160 ? "4K" : `${limit}p`}
                  </option>
               ))}
               {value.resolutionLimit !== 0 && ![720, 1080, 1440, 2160].includes(value.resolutionLimit) && (
                  <option value={value.resolutionLimit}>{value.resolutionLimit}p</option>
               )}
               <option value="0">Source</option>
            </Select>
         </Field>
         <Field icon={Gauge} label="Frame rate">
            <PresetNumberInput
               label="Frame rate"
               inputLabel="Capture frame rate"
               presets={frameRates}
               presetLabel={String}
               min={1}
               max={120}
               value={value.customFPS}
               unit="fps"
               onValueChange={(customFPS) => onChange({ customFPS })}
            />
         </Field>
         <Field icon={SlidersHorizontal} label="Compression" detail="Lower values keep more detail and use more space.">
            <div className="compression-slider">
               <Slider
                  aria-label="Capture compression"
                  min={12}
                  max={35}
                  step={1}
                  value={value.customCQ}
                  numeric
                  numberSide="start"
                  defaultValue={23}
                  snapPoints={[12, 20, 23, 35]}
                  onValueChange={(next) => onChange({ customCQ: next })}
               />
               <div className="compression-scale" aria-hidden="true">
                  <span>More detail</span>
                  <strong>{compressionLevel(value.customCQ)}</strong>
                  <span>Smaller files</span>
               </div>
            </div>
         </Field>
         <Field icon={MemoryStick} label="Replay memory" detail={replayMemoryDetail(value, memoryBytes)}>
            <Select label="Replay memory" value={String(value.replayMemoryMB)} onChange={(next) => onChange({ replayMemoryMB: Number(next) })}>
               <option value="0">{memoryBytes ? `Automatic (${memoryLabel(automaticReplayMemoryMB(memoryBytes))})` : "Automatic"}</option>
               {choices.map((megabytes) => (
                  <option key={megabytes} value={megabytes}>
                     {memoryLabel(megabytes)}
                  </option>
               ))}
            </Select>
         </Field>
         <Toggle
            icon={Cpu}
            label="Allow software encoding"
            detail="Uses your CPU if no supported hardware encoder is available."
            checked={value.allowSoftwareEncoder}
            onChange={(enabled) => onChange({ allowSoftwareEncoder: enabled })}
         />
      </>
   );
}

function useRecordingCapabilities(): RecordingCapabilities | null {
   const [capabilities, setCapabilities] = useState<RecordingCapabilities | null>(null);
   useEffect(() => {
      void api
         .recordingCapabilities()
         .then(setCapabilities)
         .catch(() => undefined);
   }, []);
   return capabilities;
}
function PresetCard({
   value,
   onChange,
   capabilities,
}: {
   value: Preferences;
   onChange: (value: Preferences) => void;
   capabilities: RecordingCapabilities | null;
}) {
   return (
      <div className="settings-surface quality-preset-card">
         <header>
            <Layers className="settings-row-icon" size={21} aria-hidden="true" />
            <span className="field-label">Preset</span>
         </header>
         <QualityPicker
            value={value.quality}
            {...(capabilities?.supported ? { recommended: capabilities.recommended } : {})}
            onChange={(quality) => onChange(applyRecordingPreset(value, quality))}
         />
      </div>
   );
}
export function QualityPresets({ value, onChange }: { value: Preferences; onChange: (value: Preferences) => void }) {
   const capabilities = useRecordingCapabilities();
   return <PresetCard value={value} onChange={onChange} capabilities={capabilities} />;
}
export function RecordingPresets({ value, onChange }: { value: Preferences; onChange: (value: Preferences) => void }) {
   const capabilities = useRecordingCapabilities();
   return (
      <>
         <PresetCard value={value} onChange={onChange} capabilities={capabilities} />
         <CustomQualityControls
            value={value}
            memoryBytes={capabilities?.memoryBytes}
            onChange={(patch) =>
               onChange({ ...value, ...patch, quality: "replayMemoryMB" in patch || "allowSoftwareEncoder" in patch ? value.quality : "custom" })
            }
         />
      </>
   );
}
