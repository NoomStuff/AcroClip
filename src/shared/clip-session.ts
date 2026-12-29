import type { Clip } from "./types";

/** A session ends after this long without a clip. */
export const sessionGap = 6 * 3_600_000;

interface ClipSession {
   clips: Clip[];
   recording: number | undefined;
}

/** Oldest first. Sessions of different games can overlap. */
function recordedSessions(clips: readonly Clip[]): ClipSession[] {
   const sessions: ClipSession[] = [];
   const known = new Map<number, ClipSession>();
   let last: ClipSession | undefined;
   for (const clip of clips.toSorted((a, b) => a.createdAt - b.createdAt)) {
      const recording = clip.capture?.session;
      const near = last && clip.createdAt - last.clips.at(-1)!.createdAt <= sessionGap ? last : undefined;
      let session = recording === undefined ? near : (known.get(recording) ?? (near?.recording === undefined ? near : undefined));
      if (session) session.clips.push(clip);
      else sessions.push((session = { clips: [clip], recording }));
      session.recording ??= recording;
      if (recording !== undefined) known.set(recording, session);
      last = session;
   }
   return sessions;
}

/** Clips by the recording session they were saved in, oldest first. Clips that don't know theirs belong with the clip before them. */
export function clipSessions(clips: readonly Clip[]): Clip[][] {
   return recordedSessions(clips).map((session) => session.clips);
}

/** The clips of the running recording session, or of the latest one when `recording` is undefined. Newest first. */
export function sessionClips(clips: readonly Clip[], recording: number | undefined, now: number): Clip[] {
   const sessions = recordedSessions(clips);
   const savedAt = (session: ClipSession) => session.clips.at(-1)!.createdAt;
   const latest = sessions.toSorted((a, b) => savedAt(b) - savedAt(a))[0];
   const running = sessions.find((session) => session.recording === recording);
   const recent = latest && latest.recording === undefined && now - savedAt(latest) <= sessionGap ? latest : undefined;
   return (recording === undefined ? latest : (running ?? recent))?.clips.toReversed() ?? [];
}
