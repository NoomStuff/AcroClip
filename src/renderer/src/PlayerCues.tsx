import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play, Volume1, Volume2, VolumeX } from "lucide-react";
import { useExitValue } from "./useExitValue";

const skipStreakMs = 800;
const cueMs = 650;

/** The brief overlays the player shows for play and pause, skips and volume steps. */
export function usePlayerCues() {
   const [flash, setFlash] = useState<{ id: number; playing: boolean } | null>(null);
   const [skip, setSkip] = useState<{ streak: number; pulse: number; seconds: number } | null>(null);
   const skipStreak = useRef({ id: 0, seconds: 0, at: 0 });
   const skipTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
   const [level, setLevel] = useState<{ streak: number; percent: number } | null>(null);
   const levelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
   useEffect(
      () => () => {
         clearTimeout(skipTimer.current);
         clearTimeout(levelTimer.current);
      },
      []
   );
   const showFlash = useCallback((playing: boolean) => setFlash({ id: performance.now(), playing }), []);
   const clearFlash = useCallback(() => setFlash(null), []);
   const showSkip = useCallback((seconds: number) => {
      const now = performance.now();
      const streak = skipStreak.current;
      const continues = now - streak.at < skipStreakMs && Math.sign(streak.seconds) === Math.sign(seconds);
      skipStreak.current = continues ? { id: streak.id, seconds: streak.seconds + seconds, at: now } : { id: now, seconds, at: now };
      setSkip({ streak: skipStreak.current.id, pulse: now, seconds: skipStreak.current.seconds });
      clearTimeout(skipTimer.current);
      skipTimer.current = setTimeout(() => setSkip(null), cueMs);
   }, []);
   const showLevel = useCallback((percent: number) => {
      const now = performance.now();
      setLevel((shown) => ({ streak: shown?.streak ?? now, percent }));
      clearTimeout(levelTimer.current);
      levelTimer.current = setTimeout(() => setLevel(null), cueMs);
   }, []);
   return { flash, skip: useExitValue(skip, 320), level: useExitValue(level, 200), showFlash, clearFlash, showSkip, showLevel };
}

export function PlayerCues({ cues, boost }: { cues: ReturnType<typeof usePlayerCues>; boost: { value: number | null; closing: boolean } }) {
   const { flash, skip, level } = cues;
   return (
      <>
         {flash && (
            <span key={flash.id} className="player-flash" aria-hidden="true" onAnimationEnd={cues.clearFlash}>
               {flash.playing ? <Play size={30} fill="currentColor" /> : <Pause size={30} fill="currentColor" />}
            </span>
         )}
         {skip.value && (
            <span
               key={skip.value.streak}
               className={`player-skip${skip.closing ? " closing" : ""}`}
               data-side={skip.value.seconds < 0 ? "back" : "forward"}
               aria-hidden="true"
            >
               <span key={`arrows-${skip.value.pulse}`} className="player-skip-arrows">
                  <Play size={11} fill="currentColor" />
                  <Play size={11} fill="currentColor" />
                  <Play size={11} fill="currentColor" />
               </span>
               <span key={`amount-${skip.value.pulse}`} className="player-skip-amount tabular">
                  {skip.value.seconds < 0 ? "−" : "+"}
                  {Math.max(1, Math.round(Math.abs(skip.value.seconds)))}s
               </span>
            </span>
         )}
         {level.value && !boost.value && (
            <span key={level.value.streak} className={`player-badge player-level${level.closing ? " closing" : ""}`} aria-hidden="true">
               {level.value.percent === 0 ? <VolumeX size={15} /> : level.value.percent < 50 ? <Volume1 size={15} /> : <Volume2 size={15} />}
               <span className="player-level-track">
                  <i style={{ width: `${level.value.percent}%` }} />
               </span>
               <span className="player-level-value tabular">
                  <span>{level.value.percent}%</span>
                  <span aria-hidden="true">100%</span>
               </span>
            </span>
         )}
         {boost.value && (
            <span className={`player-badge player-boost${boost.closing ? " closing" : ""}`} role="status" aria-label={`Playing at ${boost.value}× speed`}>
               <span className="player-boost-arrows" aria-hidden="true">
                  <Play size={10} fill="currentColor" />
                  <Play size={10} fill="currentColor" />
               </span>
               {boost.value}×
            </span>
         )}
      </>
   );
}
