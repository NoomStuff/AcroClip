import { fakeRecorderEmit } from "./recorder-fake";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, link, copyFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder, RECORDER_EXIT_TIMEOUT_MS, type RecorderErrorContext } from "./recorder";
import { defaultPreferences } from "../shared/defaults";
import type { ApplicationArtwork, RecorderState } from "../shared/types";

const roots: string[] = [];
const children: Array<Pick<Recorder, "close">> = [];
afterEach(async () => {
   for (const child of children.splice(0)) await child.close({ cancel: true });
   // Windows can hold the copied helper executable briefly after it exits.
   for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
async function fixture(
   mode:
      | "crash"
      | "pending"
      | "normal"
      | "fatal"
      | "reject-save"
      | "unacknowledged-save"
      | "save-failure"
      | "saved-source-mismatch"
      | "stray-output"
      | "hang-exit"
      | "hang"
      | "earlier-part"
      | "earlier-part-failed"
      | "status-error",
   invalidExecutable = false,
   rejectRegistration = false,
   listed?: Promise<void>
) {
   const root = await mkdtemp(join(tmpdir(), "acroclip-protocol-exit-"));
   roots.push(root);
   const executable = join(root, process.platform === "win32" ? "node.exe" : "node");
   if (invalidExecutable) await mkdir(executable);
   else await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
   await writeFile(
      join(root, "index.js"),
      `
const readline = require('node:readline');
${fakeRecorderEmit}
const mode = ${JSON.stringify(mode)};
let active = false;
emit({event:'ready',encoders:[]});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const v = JSON.parse(line);
 if(mode==='hang' && active) return;
 if(v.action==='start') {
  active=true; emit({event:'recording'});
  if(mode==='crash') setTimeout(()=>process.exit(17),80);
  if(mode==='fatal') setTimeout(()=>{emit({event:'fatal',message:'Video driver stopped responding'});emit({event:'status',active:true,availableSeconds:10});setTimeout(()=>process.exit(17),30)},30);
 }
 if(v.action==='windows') emit({event:'windows',windows:[]});
 if(mode==='status-error' && active && v.action==='status') {emit({event:'error',action:'status',message:'The listening source is unavailable'});return;}
 if(v.action==='status') emit({event:'status',active,availableSeconds:active?10:0});
 if(v.action==='stop') {active=false;emit({event:'stopped'});}
 if(v.action==='save' && mode==='pending') setTimeout(()=>process.exit(19),80);
 if(v.action==='save' && mode==='reject-save') {emit({event:'error',id:v.id,message:'Save was not accepted'});return;}
 if(v.action==='save' && mode==='unacknowledged-save') return;
 if(v.action==='save' && mode==='save-failure') setTimeout(()=>emit({event:'error',requestId:v.requestId,message:'Clip write failed'}),10);
 if(v.action==='save' && mode==='saved-source-mismatch') emit({event:'saved',requestId:v.requestId,path:v.path,source:'Previous game',sourceId:'window:previous:0'});
 if(v.action==='save' && mode==='stray-output') {process.stdout.write('Using muxer settings:\\n\\tmovie_timescale=48000\\n');emit({event:'saved',requestId:v.requestId,path:v.path,source:'Isolated fixture'});}
 if(v.action==='save' && mode.startsWith('earlier-part')) {
  emit(mode==='earlier-part' ? {event:'saved',requestId:v.requestId,path:v.path.replace('.mp4',' (640x360).mp4'),earlier:true} : {event:'error',requestId:v.requestId,earlier:true,message:'The drive is full'});
  setTimeout(()=>emit({event:'saved',requestId:v.requestId,path:v.path}),100);
 }
 if(v.action==='exit' && mode==='hang-exit') return;
 if(v.action==='exit') process.exit(0);
 if(v.id) emit({event:'response',id:v.id});
});`
   );
   const states: RecorderState[] = [];
   const errors: string[] = [];
   const failures: Array<{ message: string; context: RecorderErrorContext }> = [];
   const saved: Array<{ source: string; earlierPartOf?: string; application?: ApplicationArtwork }> = [];
   const child = new Recorder({
      nativePath: executable,
      gameCatalogPath: join(root, "catalog.json"),
      onState: (state) => states.push(state),
      onError: (message, context) => {
         errors.push(message);
         failures.push({ message, context });
      },
      onSaved: (_path, source, _requestId, capture) => {
         saved.push({
            source,
            ...(capture.earlierPartOf ? { earlierPartOf: capture.earlierPartOf } : {}),
            ...(capture.application ? { application: capture.application } : {}),
         });
         if (rejectRegistration) throw new Error("Saved clip could not be indexed");
         return listed;
      },
   });
   children.push(child);
   const start = () =>
      child.start({ ...defaultPreferences, collection: root, captureAudio: false }, [
         { id: "screen:0:0", kind: "screen", name: "Isolated fixture", thumbnail: "" },
      ]);
   if (!invalidExecutable) await start();
   return { child, states, errors, failures, saved, root, executable, start };
}

// Real process startup can exceed five seconds on Windows, especially with two fixtures.
const helperTestTimeout = process.platform === "win32" ? 15000 : 5000;
describe("a save split by a size change", () => {
   it(
      "keeps the save pending until the clip that was asked for lands",
      async () => {
         const { child, root, saved, errors } = await fixture("earlier-part");
         const file = join(root, "clip.mp4");
         await child.save(file);
         await expect.poll(() => saved.length).toBe(1);
         expect(saved[0]).toMatchObject({ earlierPartOf: file });
         expect(child.pendingSavePaths).toEqual([file]);
         await expect.poll(() => child.status.pendingSaves).toBe(0);
         expect(saved).toHaveLength(2);
         expect(saved[1]).not.toHaveProperty("earlierPartOf");
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "reports a lost earlier part and still lands the clip",
      async () => {
         const { child, root, saved, failures } = await fixture("earlier-part-failed");
         await child.save(join(root, "clip.mp4"));
         await expect.poll(() => child.status.pendingSaves).toBe(0);
         expect(saved).toHaveLength(1);
         expect(failures).toEqual([{ message: "The part from before the window changed size wasn't saved. The drive is full", context: "saved-clip" }]);
      },
      helperTestTimeout
   );
});
describe("recorder helper termination", () => {
   it(
      "ends a helper that does not exit after every save has finished",
      async () => {
         const { child, errors } = await fixture("hang-exit");
         let closed = false;
         vi.useFakeTimers();
         try {
            const closing = child.close().then(() => {
               closed = true;
            });
            await vi.advanceTimersByTimeAsync(RECORDER_EXIT_TIMEOUT_MS - 100);
            expect(closed).toBe(false);
            await vi.advanceTimersByTimeAsync(200);
            await closing;
         } finally {
            vi.useRealTimers();
         }
         expect(closed).toBe(true);
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "does not label earlier footage with a newly selected application's artwork",
      async () => {
         const { child, root, saved } = await fixture("saved-source-mismatch");
         await child.save(join(root, "earlier.mkv"), Date.now(), { id: "new-application", icon: "new-icon" });
         await expect.poll(() => saved).toEqual([{ source: "Previous game" }]);
      },
      helperTestTimeout
   );
   it(
      "keeps capturing when a child process prints to the event channel",
      async () => {
         const { child, root, saved, errors } = await fixture("stray-output");
         await child.save(join(root, "clip.mkv"));
         await expect.poll(() => saved).toEqual([{ source: "Isolated fixture" }]);
         expect(errors).toEqual([]);
         expect(child.status.state).toBe("recording");
      },
      helperTestTimeout
   );
   it(
      "keeps a save pending when its acknowledgement times out because acceptance is uncertain",
      async () => {
         const { child, root } = await fixture("unacknowledged-save");
         vi.useFakeTimers();
         try {
            const saving = expect(child.save(join(root, "uncertain.mkv"))).rejects.toThrow("didn't respond in time");
            await vi.advanceTimersByTimeAsync(20_001);
            await saving;
            expect(child.status.pendingSaves).toBe(1);
            expect(child.writingClip).toBe(true);
         } finally {
            vi.useRealTimers();
         }
         await child.close({ cancel: true });
      },
      helperTestTimeout
   );
   it(
      "releases a rejected save so shutdown does not wait for footage the helper never accepted",
      async () => {
         const { child, root, errors } = await fixture("reject-save");
         await expect(child.save(join(root, "rejected.mkv"))).rejects.toThrow("Save was not accepted");
         expect(child.status.pendingSaves).toBe(0);
         expect(child.status.state).toBe("recording");
         expect(errors).toEqual([]);
         await child.close();
         expect(child.status.state).toBe("stopped");
      },
      helperTestTimeout
   );
   it(
      "classifies asynchronous save failures without stopping healthy capture",
      async () => {
         const { child, root, failures } = await fixture("save-failure");
         await child.save(join(root, "failed.mkv"));
         await expect.poll(() => failures).toEqual([{ message: "Clip write failed", context: "save" }]);
         expect(child.status).toMatchObject({ state: "recording", pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "stops counting a clip as being written while the library still has to list it",
      async () => {
         let list!: () => void;
         const { child, root, saved } = await fixture("stray-output", false, false, new Promise((done) => (list = done)));
         await child.save(join(root, "clip.mkv"));
         await expect.poll(() => saved).toHaveLength(1);
         expect(child.status.pendingSaves).toBe(1);
         expect(child.writingClip).toBe(false);
         list();
         await expect.poll(() => child.status.pendingSaves).toBe(0);
      },
      helperTestTimeout
   );
   it(
      "distinguishes saved-file registration failures from failed writes",
      async () => {
         const { child, root, failures } = await fixture("saved-source-mismatch", false, true);
         await child.save(join(root, "saved.mkv"));
         await expect.poll(() => failures).toEqual([{ message: "Saved clip could not be indexed", context: "saved-clip" }]);
         await expect.poll(() => child.status.pendingSaves).toBe(0);
         expect(child.status.state).toBe("recording");
      },
      helperTestTimeout
   );
   it.each([false, true])(
      "releases an actual failed launch, allows close with cancel=%s, and retries after repair",
      async (cancel) => {
         const { child, errors, executable, start } = await fixture("normal", true);
         await expect(start()).rejects.toThrow(/spawn/);
         expect(child.status).toMatchObject({ state: "error", pendingSaves: 0 });
         expect(errors).toHaveLength(1);
         await child.close({ cancel });
         await rm(executable, { recursive: true });
         await link(process.execPath, executable).catch(() => copyFile(process.execPath, executable));
         await start();
         expect(child.status.state).toBe("recording");
         await child.close();
         expect(child.status.state).toBe("stopped");
         expect(errors).toHaveLength(1);
      },
      helperTestTimeout
   );
   it(
      "gives up on a capture that stops answering, and can start again",
      async () => {
         const { child, errors, start } = await fixture("hang");
         vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
         try {
            await child.close({ cancel: true });
            await start();
            await vi.advanceTimersByTimeAsync(29_000);
            expect(child.status.state).toBe("recording");
            await vi.advanceTimersByTimeAsync(2000);
         } finally {
            vi.useRealTimers();
         }
         expect(child.status).toMatchObject({ state: "error", message: "Capture stopped responding. Start it again to keep clipping." });
         expect(errors).toEqual([child.status.message]);
         await expect.poll(() => child.status.startedAt).toBe(null);
         await start();
         expect(child.status.state).toBe("recording");
      },
      helperTestTimeout
   );
   it(
      "keeps a capture that answers status polls with an error",
      async () => {
         const { child, errors, start } = await fixture("status-error");
         vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
         try {
            await child.close({ cancel: true });
            await start();
            for (let second = 0; second < 45; second++) {
               await vi.advanceTimersByTimeAsync(1000);
               await new Promise((resolve) => setTimeout(resolve, 20));
            }
         } finally {
            vi.useRealTimers();
         }
         expect(child.status.state).toBe("recording");
         expect(errors).toEqual([]);
      },
      helperTestTimeout
   );
   it(
      "keeps unexpected termination visible after its notification",
      async () => {
         const { child, errors } = await fixture("crash");
         await expect.poll(() => child.status.state).toBe("error");
         expect(errors).toEqual(["Capture stopped unexpectedly. The recorder exited with code 17."]);
         expect(child.status).toMatchObject({ message: errors[0], availableSeconds: 0, startedAt: null, pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "reports lost pending footage even if capture was deliberately stopped first",
      async () => {
         const { child, errors, root } = await fixture("pending");
         await child.save(join(root, "unsaved.mkv"));
         await child.stop();
         await child.close();
         expect(errors).toEqual(["Capture stopped unexpectedly. The recorder exited with code 19. The clip that was saving may be lost or cut short."]);
         expect(child.status).toMatchObject({ state: "error", pendingSaves: 0 });
      },
      helperTestTimeout
   );
   it(
      "retains a more useful native fatal reason after the helper exits",
      async () => {
         const { child, errors, states } = await fixture("fatal");
         await expect.poll(() => child.status.availableSeconds === 0 && child.status.startedAt === null).toBe(true);
         expect(child.status).toMatchObject({ state: "error", message: "Video driver stopped responding" });
         expect(errors).toEqual(["Video driver stopped responding"]);
         const failed = states.findIndex((state) => state.state === "error");
         expect(states.slice(failed).every((state) => state.state === "error")).toBe(true);
      },
      helperTestTimeout
   );
   it(
      "does not warn for a clean exit or informed cancellation",
      async () => {
         const clean = await fixture("normal");
         await clean.child.close();
         expect(clean.child.status.state).toBe("stopped");
         expect(clean.errors).toEqual([]);
         const cancelled = await fixture("normal");
         await cancelled.child.save(join(cancelled.root, "discarded.mkv"));
         await writeFile(join(cancelled.root, "discarded.mkv.saving.mkv"), "half a clip");
         await cancelled.child.close({ cancel: true });
         expect(existsSync(join(cancelled.root, "discarded.mkv.saving.mkv"))).toBe(false);
         expect(cancelled.child.status).toMatchObject({ state: "stopped", pendingSaves: 0, message: "" });
         expect(cancelled.errors).toEqual([]);
      },
      helperTestTimeout
   );
});
