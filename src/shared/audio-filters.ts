type AudioFilterSettings = Record<string, number | string>;
interface AudioFilterParameter {
   key: string;
   label: string;
   min: number;
   max: number;
   step: number;
   default: number;
   unit: string;
   // OBS reads these settings as whole numbers.
   integer?: boolean;
   displayScale?: number;
}
interface AudioFilterChoice {
   key: string;
   label: string;
   values: readonly { value: string; label: string; requires?: "nvidia" }[];
   // Shown only while another choice has this value.
   when?: { key: string; value: string };
}
interface AudioFilterSimpleControl {
   key: string;
   label?: string;
   steps?: readonly { value: number; label: string }[];
}
interface AudioFilterSimple {
   hint: string;
   controls: readonly AudioFilterSimpleControl[];
   // Moves the settings tied to a simple control, keeping their offset from it so advanced tweaks survive.
   update?: (settings: AudioFilterSettings, key: string, value: number) => AudioFilterSettings;
}
export interface AudioFilterDefinition {
   label: string;
   detail: string;
   parameters: readonly AudioFilterParameter[];
   choices?: readonly AudioFilterChoice[];
   simple?: AudioFilterSimple;
   // Thresholds marked on the meter of the level reaching the filter.
   meter?: readonly string[];
}
const db = (key: string, label: string, min: number, max: number, value: number, step = 0.1): AudioFilterParameter => ({
   key,
   label,
   min,
   max,
   step,
   default: value,
   unit: " dB",
});
const ms = (key: string, label: string, min: number, max: number, value: number): AudioFilterParameter => ({
   key,
   label,
   min,
   max,
   step: 1,
   default: value,
   unit: " ms",
   integer: true,
});
const ratio = (min: number, max: number, value: number, step: number): AudioFilterParameter => ({
   key: "ratio",
   label: "Ratio",
   min,
   max,
   step,
   default: value,
   unit: ":1",
});
// Linked values stay unrounded, so dragging a simple control never accumulates rounding into their offset.
const clamp = (parameter: AudioFilterParameter, value: number) => Math.min(parameter.max, Math.max(parameter.min, value));
const percent = (key: string, value: number): AudioFilterParameter => ({
   key,
   label: "Strength",
   min: 0,
   max: 1,
   step: 0.01,
   default: value,
   unit: "%",
   displayScale: 100,
});
const number = (settings: AudioFilterSettings, key: string) => Number(settings[key]);
const gateClose = db("close_threshold", "Close threshold", -60, 0, -32, 1);
const compressorOutput = db("output_gain", "Output gain", -20, 20, 7.5);
// Half the gain reduction a full-scale signal gets, so the level stays up and full scale still never clips.
const makeup = (settings: AudioFilterSettings) => (-number(settings, "threshold") * (1 - 1 / number(settings, "ratio"))) / 2;
export const audioFilterKinds = [
   "noise-suppression",
   "high-pass",
   "noise-gate",
   "expander",
   "compressor",
   "limiter",
   "gain",
   "equalizer",
   "upward-compressor",
   "invert-polarity",
] as const;
export type AudioFilterKind = (typeof audioFilterKinds)[number];
export const voiceCleanupKinds = ["high-pass", "noise-suppression", "expander", "compressor", "limiter"] as const satisfies readonly AudioFilterKind[];
export const audioFilterDefinitions: Record<AudioFilterKind, AudioFilterDefinition> = {
   "noise-suppression": {
      label: "Noise suppression",
      detail: "Removes background noise like fans and keyboards.",
      parameters: [percent("strength", 1)],
      choices: [
         {
            key: "engine",
            label: "Engine",
            values: [
               { value: "rnnoise", label: "Standard" },
               { value: "nvidia", label: "NVIDIA", requires: "nvidia" },
            ],
         },
         {
            key: "method",
            label: "Removes",
            values: [
               { value: "denoiser", label: "Noise" },
               { value: "dereverb_denoiser", label: "Noise and echo" },
               { value: "dereverb", label: "Echo" },
            ],
            when: { key: "engine", value: "nvidia" },
         },
      ],
   },
   "high-pass": {
      label: "High-pass",
      detail: "Cuts rumble, hum and desk bumps.",
      parameters: [{ key: "cutoff", label: "Cutoff", min: 20, max: 300, step: 1, default: 80, unit: " Hz", integer: true }],
      choices: [
         {
            key: "slope",
            label: "Slope",
            values: [
               { value: "24", label: "Steep" },
               { value: "12", label: "Gentle" },
            ],
         },
      ],
      simple: {
         hint: "Cuts everything below the cutoff. 80 Hz suits most voices, raise it toward 120 Hz for heavy rumble.",
         controls: [{ key: "cutoff" }],
      },
   },
   "noise-gate": {
      label: "Noise gate",
      detail: "Mutes the source while it's quiet.",
      parameters: [
         db("open_threshold", "Open threshold", -60, 0, -26, 1),
         gateClose,
         ms("attack_time", "Attack", 0, 100, 25),
         ms("hold_time", "Hold", 0, 1000, 200),
         ms("release_time", "Release", 0, 1000, 150),
      ],
      meter: ["open_threshold", "close_threshold"],
      simple: {
         hint: "Set the threshold between where the meter sits when you're quiet and when you talk.",
         controls: [{ key: "open_threshold", label: "Threshold" }],
         update: (settings, _key, value) => ({
            ...settings,
            open_threshold: value,
            close_threshold: clamp(gateClose, value - (number(settings, "open_threshold") - number(settings, "close_threshold"))),
         }),
      },
   },
   expander: {
      label: "Expander",
      detail: "Turns down quiet sounds like breathing and room noise.",
      parameters: [
         ratio(1, 10, 2, 0.1),
         db("threshold", "Threshold", -60, 0, -40),
         ms("attack_time", "Attack", 1, 100, 10),
         ms("release_time", "Release", 1, 500, 50),
         db("output_gain", "Output gain", -20, 20, 0),
      ],
      choices: [
         {
            key: "detector",
            label: "Detection",
            values: [
               { value: "RMS", label: "RMS" },
               { value: "peak", label: "Peak" },
            ],
         },
      ],
      meter: ["threshold"],
      simple: {
         hint: "Set the threshold just above where the meter sits when you're quiet. Gate cuts those sounds almost completely.",
         controls: [
            { key: "threshold" },
            {
               key: "ratio",
               label: "Strength",
               steps: [
                  { value: 2, label: "Gentle" },
                  { value: 4, label: "Strong" },
                  { value: 10, label: "Gate" },
               ],
            },
         ],
      },
   },
   compressor: {
      label: "Compressor",
      detail: "Evens out loud and quiet parts.",
      parameters: [
         ratio(1, 20, 4, 0.5),
         db("threshold", "Threshold", -60, 0, -20),
         ms("attack_time", "Attack", 1, 100, 6),
         ms("release_time", "Release", 1, 1000, 100),
         compressorOutput,
      ],
      meter: ["threshold"],
      simple: {
         hint: "Lower the threshold into your speaking level to even it out. Output gain follows to keep it as loud.",
         controls: [
            { key: "threshold" },
            {
               key: "ratio",
               label: "Strength",
               steps: [
                  { value: 2, label: "Light" },
                  { value: 4, label: "Medium" },
                  { value: 8, label: "Heavy" },
               ],
            },
         ],
         update: (settings, key, value) => {
            const next = { ...settings, [key]: value };
            return { ...next, output_gain: clamp(compressorOutput, makeup(next) + number(settings, "output_gain") - makeup(settings)) };
         },
      },
   },
   limiter: {
      label: "Limiter",
      detail: "Stops peaks from going over a set level.",
      parameters: [db("threshold", "Threshold", -30, 0, -2), ms("release_time", "Release", 1, 500, 60)],
      meter: ["threshold"],
      simple: { hint: "Nothing gets louder than the ceiling. Keep it last in the chain.", controls: [{ key: "threshold", label: "Ceiling" }] },
   },
   gain: { label: "Gain", detail: "Makes the source louder or quieter before the fader.", parameters: [db("db", "Gain", -30, 30, 0)] },
   equalizer: {
      label: "3-band equalizer",
      detail: "Adjusts bass, mids and treble.",
      parameters: [db("low", "Low", -20, 20, 0), db("mid", "Mid", -20, 20, 0), db("high", "High", -20, 20, 0)],
   },
   "upward-compressor": {
      label: "Upward compressor",
      detail: "Raises quiet sounds.",
      parameters: [
         ratio(0, 1, 0.5, 0.01),
         db("threshold", "Threshold", -60, 0, -20),
         ms("attack_time", "Attack", 1, 100, 10),
         ms("release_time", "Release", 1, 500, 50),
         db("output_gain", "Output gain", -20, 20, 0),
         { key: "knee_width", label: "Knee", min: 0, max: 20, step: 1, default: 10, unit: " dB", integer: true },
      ],
      meter: ["threshold"],
      simple: {
         hint: "Quiet sounds below the threshold get raised toward it.",
         controls: [
            { key: "threshold" },
            {
               key: "ratio",
               label: "Strength",
               steps: [
                  { value: 0.75, label: "Light" },
                  { value: 0.5, label: "Medium" },
                  { value: 0.25, label: "Strong" },
               ],
            },
         ],
      },
   },
   "invert-polarity": { label: "Invert polarity", detail: "Flips the waveform to fix phase cancellation.", parameters: [] },
};
export const maxAudioFilters = 8;
export type AudioFilterView = "simple" | "advanced";
export interface AudioFilter {
   id: string;
   kind: AudioFilterKind;
   enabled: boolean;
   // Only picks which controls show; both views edit the same settings.
   view: AudioFilterView;
   settings: AudioFilterSettings;
}
export function defaultAudioFilterSettings(kind: AudioFilterKind): AudioFilterSettings {
   const definition = audioFilterDefinitions[kind];
   return Object.fromEntries([
      ...definition.parameters.map((parameter) => [parameter.key, parameter.default] as const),
      ...(definition.choices ?? []).map((choice) => [choice.key, choice.values[0]!.value] as const),
   ]);
}
export function createAudioFilter(kind: AudioFilterKind, id: string): AudioFilter {
   return { id, kind, enabled: true, view: "simple", settings: defaultAudioFilterSettings(kind) };
}
export function updateSimpleSetting(kind: AudioFilterKind, settings: AudioFilterSettings, key: string, value: number): AudioFilterSettings {
   const update = audioFilterDefinitions[kind].simple?.update;
   return update ? update(settings, key, value) : { ...settings, [key]: value };
}
// The settings simple controls alone would produce: their current values on the nearest step, with everything else at its default.
export function simpleAudioFilterSettings(kind: AudioFilterKind, settings: AudioFilterSettings): AudioFilterSettings {
   return (audioFilterDefinitions[kind].simple?.controls ?? []).reduce((current, control) => {
      const value = number(settings, control.key);
      const nearest = control.steps?.reduce(
         (best, step) => (Math.abs(step.value - value) < Math.abs(best - value) ? step.value : best),
         control.steps[0]!.value
      );
      return updateSimpleSetting(kind, current, control.key, nearest ?? value);
   }, defaultAudioFilterSettings(kind));
}
export function simpleCoversAudioFilter(kind: AudioFilterKind, settings: AudioFilterSettings): boolean {
   const simple = audioFilterDefinitions[kind].simple;
   if (!simple) return true;
   const canonical = simpleAudioFilterSettings(kind, settings);
   return (
      simple.controls.every((control) => !control.steps || control.steps.some((step) => step.value === settings[control.key])) &&
      Object.entries(canonical).every(([key, value]) => {
         const current = settings[key];
         return typeof value === "number" && typeof current === "number" ? Math.abs(current - value) < 1e-6 : current === value;
      })
   );
}
