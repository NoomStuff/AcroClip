import { describe, expect, it } from "vitest";
import type { AppEvent } from "../shared/types";
import { UnseenNotices } from "./unseen-notices";

function hiddenWindow() {
   const page = { shown: false };
   const sent: AppEvent[] = [];
   return {
      page,
      sent,
      notices: new UnseenNotices(
         () => page.shown,
         (event) => sent.push(event)
      ),
   };
}
const problem = (message: string, key?: string): AppEvent => ({ type: "notice", message, error: true, ...(key ? { key } : {}) });

describe("problems reported while nobody can see the window", () => {
   it("shows a dead clip shortcut once the page loads, and only once", () => {
      const { page, sent, notices } = hiddenWindow();
      page.shown = true;
      notices.send(problem("The Save clip shortcut couldn't be set.", "shortcut:saveClip"));
      expect(sent).toEqual([]);
      notices.setPageReady(true);
      notices.show();
      expect(sent).toEqual([{ ...problem("The Save clip shortcut couldn't be set.", "shortcut:saveClip"), chip: true, toast: false }]);
   });

   it("opens what a banner points at once a new page listens, and only the last one", () => {
      const { notices } = hiddenWindow();
      const opened: string[] = [];
      notices.whenPageReady(() => opened.push("first"));
      notices.whenPageReady(() => opened.push("second"));
      expect(opened).toEqual([]);
      notices.setPageReady(true);
      notices.setPageReady(true);
      expect(opened).toEqual(["second"]);
      notices.whenPageReady(() => opened.push("third"));
      expect(opened).toEqual(["second", "third"]);
   });

   it("keeps the latest of each problem until the window opens from the tray, without solved ones or passing news", () => {
      const { page, sent, notices } = hiddenWindow();
      notices.setPageReady(true);
      notices.send(problem("Couldn't save clip", "save"));
      notices.send(problem("Couldn't save clip again", "save"));
      notices.send(problem("Couldn't start capture", "capture"));
      notices.send({ type: "notice-clear", key: "capture" });
      notices.send(problem("Saving timed out", "save-timeout"));
      notices.send({ type: "notice", message: "Clip saved", error: false, key: "save-timeout" });
      sent.length = 0;
      page.shown = true;
      notices.show();
      expect(sent.map((event) => event.type === "notice" && event.message)).toEqual(["Couldn't save clip again"]);
   });
});
