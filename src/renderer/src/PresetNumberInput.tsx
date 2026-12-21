import { useEffect, useRef, useState } from "react";
import { useFieldDescription } from "./field-accessibility";
import { SelectionIndicator } from "./SelectionIndicator";
import { NumberField } from "./NumberField";

export function PresetNumberInput({
   label,
   inputLabel,
   presets,
   presetLabel,
   value,
   unit,
   min,
   max,
   step = 1,
   onValueChange,
}: {
   label: string;
   inputLabel: string;
   presets: readonly number[];
   presetLabel: (value: number) => string;
   value: number;
   unit: string;
   min: number;
   max: number;
   step?: number;
   onValueChange: (value: number) => void;
}) {
   const description = useFieldDescription();
   const [chosen, setChosen] = useState(false);
   const [switched, setSwitched] = useState(false);
   const [focusField, setFocusField] = useState(false);
   const [draft, setDraft] = useState<string | null>(null);
   const input = useRef<HTMLInputElement>(null);
   const custom = chosen || !presets.includes(value);
   useEffect(() => {
      if (!focusField) return;
      input.current?.focus();
      input.current?.select();
      setFocusField(false);
   }, [focusField]);
   return (
      <div className="segmented moving-selection preset-number" role="group" aria-label={`${label} choices`} data-row-ignore="">
         <SelectionIndicator value={custom ? "custom" : String(value)} selector=".selected" />
         {presets.map((preset) => (
            <button
               key={preset}
               className={!custom && value === preset ? "selected" : ""}
               aria-pressed={!custom && value === preset}
               onClick={() => {
                  if (custom) setSwitched(true);
                  setChosen(false);
                  onValueChange(preset);
               }}
            >
               {presetLabel(preset)}
            </button>
         ))}
         {/* The slot keeps the width of its Custom label either way, so switching never shifts the presets under the pointer. */}
         <span className="preset-number-custom" data-switched={switched || undefined}>
            <span className="preset-number-sizer" aria-hidden="true">
               Custom
            </span>
            {custom ? (
               <NumberField className="selected" unit={unit}>
                  <input
                     ref={input}
                     type="number"
                     min={min}
                     max={max}
                     step={step}
                     aria-label={inputLabel}
                     aria-describedby={description}
                     value={draft ?? value}
                     onChange={(event) => {
                        const next = event.currentTarget.valueAsNumber;
                        setDraft(event.currentTarget.value);
                        if (Number.isFinite(next) && next >= min && next <= max) onValueChange(next);
                     }}
                     onBlur={() => setDraft(null)}
                  />
               </NumberField>
            ) : (
               <button
                  aria-pressed={false}
                  onClick={() => {
                     setSwitched(true);
                     setChosen(true);
                     setFocusField(true);
                  }}
               >
                  Custom
               </button>
            )}
         </span>
      </div>
   );
}
