import { useMemo } from "react";
import type { CSSProperties } from "react";
import { ChartNoAxesColumn, Play } from "lucide-react";
import type { Clip } from "../../shared/types";
import type { StatsSummary } from "../../shared/stats-summary";
import { ApplicationIcon } from "./ApplicationIcon";
import { Button } from "./ui";
import { formatDuration, formatTime } from "./format";
import { clipperTraits, statsInsights, type Trait } from "./stats-insights";
import type { Tone } from "../../shared/palette";
import { ClipThumb, SectionHeading, smoothPath } from "./StatsParts";
import { clipTitle, dayKey, minimums, plural, recordOrder, recordSpans, recordTones, toneOrder, traitLook, weekdayNames } from "./stats-model";
import type { GameLooks, OpenClip } from "./stats-model";

export function Highlights({
   summary,
   clips,
   icons,
   looks,
   openClip,
}: {
   summary: StatsSummary;
   clips: Clip[];
   icons: Record<string, string>;
   looks: GameLooks;
   openClip: OpenClip;
}) {
   const records = useMemo(() => statsInsights(summary).sort((a, b) => recordOrder.indexOf(a.id) - recordOrder.indexOf(b.id)), [summary]);
   const clipById = useMemo(() => new Map(clips.map((clip) => [clip.id, clip])), [clips]);
   const top = summary.watching.topClips.flatMap((entry) => {
      const clip = clipById.get(entry.clipId);
      return clip ? [{ entry, clip }] : [];
   });
   const runners = top.slice(1, 5).filter(({ entry }) => entry.views >= 2);
   const traits = useMemo(() => clipperTraits(summary).slice(0, 4), [summary]);
   const showRecords = summary.saves.newClips >= minimums.records && records.length > 0;
   if (!traits.length && !top.length && !showRecords)
      return (
         <div className="stats-blank stats-quiet">
            <ChartNoAxesColumn size={30} aria-hidden="true" />
            <strong>Nothing to highlight yet</strong>
            <span>Your clipping style, most watched clips and records show up here as you save and watch more.</span>
         </div>
      );
   return (
      <>
         <Style traits={traits} />
         {top.length > 0 && (
            <section>
               <SectionHeading title="Most watched" />
               <>
                  <TopClip clip={top[0]!.clip} entry={top[0]!.entry} openClip={openClip} />
                  {/* A short or thin list of runners-up reads as noise, so it shows only when it's full. */}
                  {runners.length === 4 && (
                     <ol className="stats-clips stats-runners">
                        {runners.map(({ entry, clip }, index) => (
                           <li key={clip.id} style={{ "--index": index } as CSSProperties}>
                              <button className="stats-clip" onClick={() => openClip(clip, undefined, playFrom(entry, clip.duration))}>
                                 <ClipThumb clip={clip} />
                                 <strong className="truncate" data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
                                    {clipTitle(clip)}
                                 </strong>
                                 <small>
                                    #{index + 2} · {plural(entry.views, "view")}
                                 </small>
                              </button>
                           </li>
                        ))}
                     </ol>
                  )}
               </>
            </section>
         )}
         {showRecords && (
            <section>
               <SectionHeading title="Records" />
               <div className="stats-spotlight">
                  {records.map((insight, index) => {
                     const [columns, rows] = recordSpans[records.length]?.[index] ?? [1, 1];
                     const week = insight.id === "best-day" && rows > 1 ? bestWeek(summary.days, summary.records.bestDay!.date) : null;
                     const gameColor = insight.game ? looks.color(insight.value) : undefined;
                     return (
                        <div
                           key={insight.id}
                           className="stats-spot"
                           data-tone={recordTones[insight.id]}
                           data-game={insight.game ? "" : undefined}
                           data-big={rows > 1 || undefined}
                           style={
                              {
                                 gridColumn: `span ${columns}`,
                                 gridRow: `span ${rows}`,
                                 "--index": index,
                                 ...(gameColor ? { "--accent": gameColor } : {}),
                              } as CSSProperties
                           }
                        >
                           <span className="stats-spot-label">{insight.label}</span>
                           <strong data-tooltip={insight.value} data-tooltip-overflow="">
                              {insight.game && <ApplicationIcon src={icons[looks.iconKey(insight.value, insight.game)]} size={24} />}
                              <span className="truncate">{insight.value}</span>
                           </strong>
                           {insight.detail && <small>{insight.detail}</small>}
                           {insight.usual && (
                              <span className="stats-spot-usual">
                                 {week ? (
                                    <span className="stats-spot-week" aria-hidden="true">
                                       {week.map((entry, day) => (
                                          <span
                                             key={entry.date}
                                             data-best={entry.best || undefined}
                                             style={{ "--fill": entry.fill, "--index": day } as CSSProperties}
                                          >
                                             <span />
                                             <small>{entry.label}</small>
                                          </span>
                                       ))}
                                    </span>
                                 ) : insight.id === "streak" ? (
                                    <span className="stats-streak" aria-hidden="true">
                                       {Array.from({ length: Math.min(14, summary.streaks.longest) }, (_, day) => (
                                          <span
                                             key={day}
                                             data-on={day < Math.round(insight.usual!.fraction * Math.min(14, summary.streaks.longest)) || undefined}
                                             style={{ "--index": day } as CSSProperties}
                                          />
                                       ))}
                                    </span>
                                 ) : (
                                    <span className="stats-versus" style={{ "--fill": insight.usual.fraction } as CSSProperties} aria-hidden="true" />
                                 )}
                                 <small>{insight.usual.text}</small>
                              </span>
                           )}
                        </div>
                     );
                  })}
               </div>
            </section>
         )}
      </>
   );
}
/** The week around the best day, so the record stands next to the days beside it. */
function bestWeek(days: StatsSummary["days"], best: string) {
   const counts = new Map(days.map((entry) => [entry.date, entry.moments]));
   const [year, month, date] = best.split("-").map(Number) as [number, number, number];
   const week = Array.from({ length: 7 }, (_, index) => {
      const day = new Date(year, month - 1, date + index - 3);
      return { date: dayKey(day), label: weekdayNames[day.getDay()]!.slice(0, 2), count: counts.get(dayKey(day)) ?? 0 };
   });
   const max = Math.max(1, ...week.map((entry) => entry.count));
   return week.map((entry) => ({ ...entry, fill: entry.count / max, best: entry.date === best }));
}
/** The strongest trait leads; the runners-up sit beside it. */
function Style({ traits }: { traits: Trait[] }) {
   const [main, ...rest] = traits;
   if (!main) return null;
   // Each trait keeps its own color unless one shown before it already took that color.
   const tones = traits.reduce<Tone[]>((taken, trait) => {
      const wanted = traitLook(trait.id).tone;
      return [...taken, taken.includes(wanted) ? toneOrder.find((tone) => !taken.includes(tone))! : wanted];
   }, []);
   const look = { ...traitLook(main.id), tone: tones[0]! };
   return (
      <section className="stats-style">
         <div className="stats-style-main" data-tone={look.tone}>
            <look.icon className="stats-style-mark" size={88} strokeWidth={1.25} aria-hidden="true" />
            <span className="stats-style-label">Your clipping style</span>
            <strong>{main.title}</strong>
            <p>{main.detail}</p>
         </div>
         {rest.length > 0 && (
            <ul className="stats-style-more" style={{ "--count": rest.length } as CSSProperties}>
               {rest.map((trait, index) => {
                  const { icon: Icon } = traitLook(trait.id);
                  const tone = tones[index + 1];
                  return (
                     <li key={trait.id} data-tone={tone} style={{ "--index": index } as CSSProperties}>
                        <Icon size={18} aria-hidden="true" />
                        <strong>{trait.title}</strong>
                        <span>{trait.detail}</span>
                     </li>
                  );
               })}
            </ul>
         )}
      </section>
   );
}
type TopEntry = StatsSummary["watching"]["topClips"][number];
const leadInSeconds = 5;
/** Starts ahead of the most replayed stretch, so what leads up to it plays too. The peak is the middle of that stretch. */
const playFrom = (entry: TopEntry, duration: number) =>
   entry.replayPeak === null ? undefined : { play: Math.max(0, entry.replayPeak - duration / entry.heat.length / 2 - leadInSeconds) };
function TopClip({ clip, entry, openClip }: { clip: Clip; entry: TopEntry; openClip: OpenClip }) {
   const play = () => openClip(clip, undefined, playFrom(entry, clip.duration));
   return (
      <div className="stats-feature">
         <button className="stats-clip" onClick={play} aria-label={`Play ${clipTitle(clip)}`}>
            <ClipThumb clip={clip} />
         </button>
         <div className="stats-feature-text">
            <div>
               <strong className="stats-feature-name truncate" data-tooltip={clipTitle(clip)} data-tooltip-overflow="">
                  {clipTitle(clip)}
               </strong>
               <span className="stats-feature-meta">
                  {plural(entry.views, "view")} · {formatDuration(entry.watchSeconds)} watched
               </span>
            </div>
            {Math.max(...entry.heat) > 0 && clip.duration > 0 && <ReplayChart heat={entry.heat} duration={clip.duration} peak={entry.replayPeak} />}
            {entry.replayPeak !== null && (
               <Button className="stats-feature-play" onClick={play}>
                  <Play size={16} aria-hidden="true" />
                  Play the best part
               </Button>
            )}
         </div>
      </div>
   );
}
/** How often playback passed each stretch of the clip, with the most replayed moment marked. */
function ReplayChart({ heat, duration, peak }: { heat: number[]; duration: number; peak: number | null }) {
   const max = Math.max(...heat);
   const points = heat.map((value, index): [number, number] => [((index + 0.5) / heat.length) * 100, 100 - (value / max) * 88]);
   const line = smoothPath(points);
   const top = heat.indexOf(max);
   return (
      <figure className="stats-replay" data-tone="pink">
         <figcaption>
            <span>What you replay</span>
            {peak !== null && <span className="stats-muted">Most at {formatTime(peak)}</span>}
         </figcaption>
         <div className="stats-replay-plot">
            <svg className="stats-area-fill" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
               <path d={`${line} L${points.at(-1)![0]} 100 L${points[0]![0]} 100Z`} />
            </svg>
            <svg className="stats-area-line" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
               <path d={line} vectorEffect="non-scaling-stroke" />
            </svg>
            {peak !== null && <span className="stats-replay-peak" style={{ left: `${points[top]![0]}%` }} aria-hidden="true" />}
         </div>
         <div className="stats-replay-axis" aria-hidden="true">
            <span>0:00</span>
            <span>{formatTime(duration)}</span>
         </div>
      </figure>
   );
}

/* Library */
