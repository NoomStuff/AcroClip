import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UpdateState } from "../shared/types";
import { UpdateNotice } from "./update-notice";

let folder: string;
beforeEach(async () => {
   folder = await mkdtemp(join(tmpdir(), "acroclip-update-notice-"));
   vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});
afterEach(async () => {
   vi.useRealTimers();
   await rm(folder, { recursive: true, force: true });
});
const ready = (version: string): UpdateState => ({ state: "ready", version, progress: 100, message: "", mode: "automatic" });

function setup(state: UpdateState = ready("1.1.0")) {
   const now = { update: state, calm: true };
   const show = vi.fn();
   const create = () => new UpdateNotice({ path: join(folder, "notice.json"), update: () => now.update, calm: () => Promise.resolve(now.calm), show });
   return { now, show, create };
}
async function looks(count: number) {
   for (let index = 0; index < count; index++) {
      vi.advanceTimersByTime(10_000);
      await new Promise((resolve) => setTimeout(resolve, 15));
   }
}

it("waits until it has been calm for two looks, then shows a version once", async () => {
   const { now, show, create } = setup();
   now.calm = false;
   await create().start();
   await looks(3);
   now.calm = true;
   await looks(1);
   expect(show).not.toHaveBeenCalled();
   await looks(3);
   expect(show).toHaveBeenCalledOnce();
   await create().start();
   await looks(3);
   expect(show).toHaveBeenCalledOnce();
});
it("holds a second version until a day after the first", async () => {
   const { now, show, create } = setup();
   const notice = create();
   await notice.start();
   await looks(2);
   now.update = ready("1.2.0");
   notice.changed();
   await looks(3);
   expect(show).toHaveBeenCalledOnce();
   vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
   await looks(2);
   expect(show).toHaveBeenCalledTimes(2);
});
it("stays quiet while an update still downloads", async () => {
   const { show, create } = setup({ ...ready("1.1.0"), state: "available" });
   await create().start();
   await looks(3);
   expect(show).not.toHaveBeenCalled();
});
