import { describe, expect, it, vi } from "vitest";
import { defaultPreferences } from "../shared/defaults";
import type { Clip, Job } from "../shared/types";
import { LastClip } from "./last-clip";

const clip = (id: string, createdAt: number, size: number, shareables: Clip["shareables"] = []) =>
   ({ id, createdAt, size, shareables, name: id, path: `/${id}.mp4`, thumbnail: "" }) as unknown as Clip;

function setup(clips: Clip[], jobs: Job[] = [], saving = false) {
   const copy = vi.fn(() => Promise.resolve());
   const create = vi.fn((id: string, targetMB: number) => {
      const target = clips.find((item) => item.id === id)!;
      target.shareables = [{ id: "s", path: "/s.mp4", relativePath: "s.mp4", size: 19e6, targetMB, createdAt: 0 }];
      return Promise.resolve();
   });
   const said: string[] = [];
   const last = new LastClip({
      clips: () => clips,
      jobs: () => jobs,
      saving: () => saving,
      preferences: () => ({ ...defaultPreferences, shareSizeMB: 20 }),
      create,
      copy,
      thumbnail: () => "",
      notices: { notice: (message) => said.push(message) },
   });
   return { last, copy, create, said };
}

describe("copying the last clip", () => {
   it("copies the newest clip as it is when it fits the size limit", async () => {
      const { last, copy, create } = setup([clip("old", 1, 5e6), clip("new", 2, 6e6)]);
      await last.copy();
      expect(copy).toHaveBeenCalledWith("/new.mp4");
      expect(create).not.toHaveBeenCalled();
   });
   it("makes a shareable first and only copies it on the next press", async () => {
      const { last, copy, said } = setup([clip("big", 1, 90e6)]);
      await last.copy();
      expect(copy).not.toHaveBeenCalled();
      expect(said).toEqual(["Making a 20 MB shareable", "Shareable ready"]);
      await last.copy();
      expect(copy).toHaveBeenCalledWith("/s.mp4");
   });
   it("never falls back to an older clip while one is saving", async () => {
      const { last, copy } = setup([clip("old", 1, 5e6)], [], true);
      await last.copy();
      expect(copy).not.toHaveBeenCalled();
   });
});
