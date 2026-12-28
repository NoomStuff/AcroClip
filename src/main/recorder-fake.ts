// Fake recorders in tests send only the fields they care about; emit completes each event the way the real recorder sends it.
const defaults = {
   ready: { audioMonitor: true, audioListen: true, version: "test", encoders: [] },
   recording: { encoder: "test" },
   status: {
      fullscreen: false,
      active: false,
      waiting: false,
      source: "",
      message: "",
      audioWarning: "",
      historyWarning: "",
      bufferedSource: "",
      bufferedSourceId: "",
      bufferedSourceKind: "screen",
      monitorMessage: "",
      listeningMessage: "",
      audioIssues: {},
      sourceId: "",
      sourceKind: "screen",
      captureMethod: "window",
      availableSeconds: 0,
      pendingSaves: 0,
   },
   saved: { previousFootage: false, secondsSinceCapture: 0, source: "", sourceId: "", earlier: false, overlapSeconds: 0, gapSeconds: 0 },
   error: { message: "" },
};
export const fakeRecorderEmit = `const eventDefaults = ${JSON.stringify(defaults)};
const emit = x => process.stdout.write(JSON.stringify({...(eventDefaults[x.event] ?? {}), ...x})+'\\n');`;
