import { MotionList } from "./MotionList";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Gamepad2, Plus, Trash2 } from "lucide-react";
import type { RefObject } from "react";
import type { CustomGame, GameCandidate, GameCatalogSnapshot, Preferences } from "../../shared/types";
import { api, describeError } from "./desktop";
import { Button, IconButton, SearchInput } from "./ui";
import { DropdownSelect } from "./DropdownSelect";
import { applicationChoiceName, applicationChoices } from "./application-choices";
import { DialogPanel } from "./Dialog";
import { ApplicationIcon } from "./ApplicationIcon";
import { gameSuggestions, storeGame } from "../../shared/game-suggestions";
let cachedCatalog: GameCatalogSnapshot | null = null;
let cachedRunning: GameCandidate[] = [];
const loadRunning = () =>
   api.games().then((value) => {
      cachedRunning = value;
      return value;
   });
const sameCatalog = (a: GameCatalogSnapshot, b: GameCatalogSnapshot) =>
   a.source === b.source && a.entries.length === b.entries.length && a.entries.every((entry, index) => entry.id === b.entries[index]?.id);
const loadCatalog = () =>
   api.gameCatalog().then((value) => {
      if (!cachedCatalog || !sameCatalog(cachedCatalog, value)) cachedCatalog = value;
      return cachedCatalog;
   });
void loadCatalog().catch(() => undefined);
const gameSkeletonWidths: Array<[name: number, executable: number]> = [
   [34, 22],
   [48, 30],
   [28, 18],
   [42, 34],
   [36, 24],
   [52, 28],
];
const executableKey = (value: string) => value.replaceAll("\\", "/").toLowerCase();
const withAddedGame = (games: CustomGame[], game: CustomGame): CustomGame[] => [
   ...games.filter((item) => executableKey(item.executable) !== executableKey(game.executable)),
   game,
];
const suggestedName = (game: GameCandidate | undefined) =>
   (game ? game.gameName || storeGame(game.executable)?.name || applicationChoiceName(game) : "").slice(0, 200);
const addableGames = (running: readonly GameCandidate[], additions: CustomGame[]) => {
   const found = applicationChoices(running);
   const suggested = new Set(gameSuggestions(found, additions).map((item) => item.id));
   return [...found].sort((a, b) => Number(suggested.has(b.id)) - Number(suggested.has(a.id)));
};
function AddGameDialog({ additions, add, close }: { additions: CustomGame[]; add: (game: CustomGame) => void | Promise<void>; close: () => void }) {
   const [candidates, setCandidates] = useState(() => addableGames(cachedRunning, additions));
   const [selected, setSelected] = useState(() => candidates[0]?.id ?? ""),
      [name, setName] = useState(() => suggestedName(candidates[0])),
      [loading, setLoading] = useState(!cachedRunning.length),
      [saving, setSaving] = useState(false),
      [error, setError] = useState("");
   const edited = useRef(false);
   const chosen = useRef(selected);
   const load = useCallback(async () => {
      setError("");
      try {
         const games = addableGames(await loadRunning(), additions);
         setCandidates(games);
         const kept = games.find((item) => item.id === chosen.current) ?? games[0];
         if (!edited.current || kept?.id !== chosen.current) {
            edited.current = false;
            setName(suggestedName(kept));
         }
         chosen.current = kept?.id ?? "";
         setSelected(chosen.current);
      } catch (reason) {
         setError(describeError(reason));
      } finally {
         setLoading(false);
      }
   }, [additions]);
   useEffect(() => {
      void load();
      const refresh = () => void load();
      window.addEventListener("focus", refresh);
      return () => window.removeEventListener("focus", refresh);
   }, [load]);
   const game = candidates.find((item) => item.id === selected);
   const full = additions.length >= 500 && !additions.some((item) => executableKey(item.executable) === executableKey(game?.executable ?? ""));
   const submit = async () => {
      if (!game || !name.trim() || full) return;
      setSaving(true);
      setError("");
      try {
         await add({ name: name.trim(), executable: game.executable });
         close();
      } catch (reason) {
         setError(describeError(reason));
      } finally {
         setSaving(false);
      }
   };
   return (
      <DialogPanel title="Add game" close={close}>
         <form
            className="game-add-form"
            onSubmit={(event) => {
               event.preventDefault();
               void submit();
            }}
         >
            <p>Choose an open app to recognize as a game.</p>
            <DropdownSelect
               label="Running application"
               value={selected}
               disabled={saving}
               options={
                  candidates.length
                     ? candidates.map((item) => ({
                          value: item.id,
                          label: applicationChoiceName(item),
                          icon: <ApplicationIcon size={16} src={item.appIcon} />,
                       }))
                     : [{ value: "", label: loading ? "Finding apps…" : "Open the game, then come back here", disabled: true }]
               }
               onChange={(id) => {
                  edited.current = false;
                  chosen.current = id;
                  setSelected(id);
                  setName(suggestedName(candidates.find((item) => item.id === id)));
               }}
            />
            {game?.executable && (
               <p className="game-add-executable" data-tooltip={game.executable} data-tooltip-overflow="">
                  {game.executable}
               </p>
            )}
            <label className="game-name">
               Game name
               <input
                  aria-label="Game name"
                  maxLength={200}
                  value={name}
                  disabled={!game || saving}
                  onChange={(event) => {
                     edited.current = true;
                     setName(event.target.value);
                  }}
               />
            </label>
            {(error || full) && (
               <p className="game-error" role="alert">
                  {error || "You can add up to 500 applications."}
               </p>
            )}
            <div className="dialog-actions">
               <Button type="button" onClick={close}>
                  Cancel
               </Button>
               <Button type="submit" className="primary" busy={saving} disabled={!game || !name.trim() || full}>
                  Add to games
               </Button>
            </div>
         </form>
      </DialogPanel>
   );
}
export function GameManagement({
   preferences,
   change,
   searchRef,
}: {
   preferences: Preferences;
   change: (games: CustomGame[]) => void;
   searchRef: RefObject<HTMLInputElement | null>;
}) {
   const [catalog, setCatalog] = useState<GameCatalogSnapshot | null>(cachedCatalog),
      [error, setError] = useState(""),
      [query, setQuery] = useState(""),
      [limit, setLimit] = useState(80),
      [adding, setAdding] = useState(false),
      [running, setRunning] = useState<GameCandidate[]>(cachedRunning),
      [icons, setIcons] = useState<Record<string, string>>({});
   useEffect(() => {
      let disposed = false;
      void loadRunning()
         .then((value) => {
            if (!disposed) setRunning(value);
         })
         .catch(() => undefined);
      return () => {
         disposed = true;
      };
   }, []);
   const addedExecutables = preferences.customGames.map((game) => game.executable).join("\0");
   useEffect(() => {
      let disposed = false;
      if (addedExecutables)
         void api
            .gameIcons(addedExecutables.split("\0"))
            .then((value) => {
               if (!disposed) setIcons(value);
            })
            .catch(() => undefined);
      return () => {
         disposed = true;
      };
   }, [addedExecutables]);
   const suggestions = useMemo(() => gameSuggestions(running, preferences.customGames), [running, preferences.customGames]);
   useEffect(() => {
      let disposed = false;
      void loadCatalog()
         .then((value) => {
            if (!disposed) setCatalog(value);
         })
         .catch((reason: unknown) => {
            if (!disposed && !cachedCatalog) setError(describeError(reason));
         });
      return () => {
         disposed = true;
      };
   }, []);
   const entries = useMemo(() => {
      const known = catalog?.source === "saved" ? catalog.entries : [],
         index = new Map<string, Array<{ id: string; suffix: string }>>();
      for (const game of known)
         for (const exe of game.executables) {
            const suffix = executableKey(exe),
               base = suffix.split("/").at(-1)!;
            const bucket = index.get(base) ?? [];
            bucket.push({ id: game.id, suffix });
            index.set(base, bucket);
         }
      const overridden = new Set<string>();
      const added = preferences.customGames.map((game) => {
         const exe = executableKey(game.executable),
            matches = new Set(
               (index.get(exe.split("/").at(-1)!) ?? []).filter((item) => exe === item.suffix || exe.endsWith("/" + item.suffix)).map((item) => item.id)
            );
         if (matches.size === 1) overridden.add([...matches][0]!);
         return { id: "added:" + exe, name: game.name, executables: [game.executable], added: true };
      });
      return [...known.filter((game) => !overridden.has(game.id)).map((game) => ({ ...game, added: false })), ...added].sort(
         (a, b) => Number(b.added) - Number(a.added) || a.name.localeCompare(b.name)
      );
   }, [catalog, preferences.customGames]);
   const filtered = useMemo(() => {
      const value = query.trim().toLowerCase();
      return entries.filter((game) => !value || game.name.toLowerCase().includes(value) || game.executables.some((exe) => exe.toLowerCase().includes(value)));
   }, [entries, query]);
   const sentinel = useRef<HTMLDivElement>(null);
   const visibleEntries = filtered.slice(0, limit);
   useEffect(() => {
      const node = sentinel.current;
      if (!node || limit >= filtered.length) return;
      const observer = new IntersectionObserver(
         ([entry]) => {
            if (entry?.isIntersecting) setLimit((current) => current + 80);
         },
         { root: node.closest(".settings-scroll"), rootMargin: "400px" }
      );
      observer.observe(node);
      return () => observer.disconnect();
   }, [limit, filtered.length]);
   const renderGame = (game: (typeof entries)[number]) => (
      <div className="game-entry settings-surface" role="listitem">
         {game.added && icons[game.executables[0]!] ? <ApplicationIcon size={21} src={icons[game.executables[0]!]} /> : <Gamepad2 size={21} />}
         <div>
            <span className="game-entry-name" data-tooltip={game.name} data-tooltip-overflow="">
               {game.name}
            </span>
            <span className="game-executables" data-tooltip={game.executables.join(", ")} data-tooltip-overflow="">
               {game.executables.join(", ")}
            </span>
         </div>
         {game.added && (
            <IconButton
               label={`Remove ${game.name}`}
               onClick={() => change(preferences.customGames.filter((item) => executableKey(item.executable) !== executableKey(game.executables[0]!)))}
            >
               <Trash2 size={15} />
            </IconButton>
         )}
      </div>
   );
   return (
      <div className="game-settings">
         <div className="game-toolbar">
            <SearchInput
               label="Search games"
               placeholder="Search games or applications"
               value={query}
               inputRef={searchRef}
               onChange={(value) => {
                  setQuery(value);
                  setLimit(80);
               }}
            />
            <Button onClick={() => setAdding(true)} disabled={preferences.customGames.length >= 500}>
               <Plus size={16} />
               Add game
            </Button>
         </div>
         {suggestions.length > 0 && !query.trim() && (
            <section className="game-group" aria-label="Running games AcroClip doesn't recognize">
               <h3 className="game-category">Running, not recognized</h3>
               <div className="game-list" role="list" aria-label="Running games AcroClip doesn't recognize">
                  {suggestions.map((game) => (
                     <div className="game-entry settings-surface" role="listitem" key={game.executable}>
                        <ApplicationIcon size={21} src={running.find((item) => item.executable === game.executable)?.appIcon} />
                        <div>
                           <span className="game-entry-name" data-tooltip={game.suggestedName} data-tooltip-overflow="">
                              {game.suggestedName}
                           </span>
                           <span className="game-executables" data-tooltip={game.executable} data-tooltip-overflow="">
                              {game.store} · {game.executable}
                           </span>
                        </div>
                        <IconButton
                           label={`Add ${game.suggestedName}`}
                           disabled={preferences.customGames.length >= 500}
                           onClick={() => change(withAddedGame(preferences.customGames, { name: game.suggestedName, executable: game.executable }))}
                        >
                           <Plus size={15} />
                        </IconButton>
                     </div>
                  ))}
               </div>
            </section>
         )}
         <div className="game-fold" data-open={visibleEntries.some((game) => game.added) || undefined}>
            <section className="game-group" aria-label="Added games">
               <h3 className="game-category">Added games</h3>
               <div className="game-list" role="list" aria-label="Added games">
                  <MotionList items={visibleEntries.filter((game) => game.added)}>{renderGame}</MotionList>
               </div>
            </section>
         </div>
         {catalog && (
            <div className="game-list-summary">
               <span>{filtered.filter((game) => !game.added).length.toLocaleString()} games</span>
            </div>
         )}
         {error && (
            <p className="game-error" role="alert">
               {error}
            </p>
         )}
         <div className="game-list" role="list" aria-label="Games">
            <MotionList items={visibleEntries.filter((game) => !game.added)} identity={catalog ? "ready" : "loading"}>
               {renderGame}
            </MotionList>
            {!catalog && !error && (
               <div className="skeleton-reveal" aria-hidden="true">
                  {gameSkeletonWidths.map(([name, executable], row) => (
                     <div key={row} className="game-entry settings-surface game-skeleton">
                        <span className="game-skeleton-icon skeleton" />
                        <div>
                           <span className="game-skeleton-name skeleton" style={{ width: `${name}%` }} />
                           <span className="game-skeleton-executable skeleton" style={{ width: `${executable}%` }} />
                        </div>
                     </div>
                  ))}
               </div>
            )}
         </div>
         {catalog && !filtered.length && <p className="game-empty">No matching games.</p>}
         <div ref={sentinel} aria-hidden="true" />
         {adding && (
            <AddGameDialog
               additions={preferences.customGames}
               add={(game) => {
                  change(withAddedGame(preferences.customGames, game));
                  setQuery("");
                  searchRef.current?.closest(".settings-scroll")?.scrollTo({ top: 0, behavior: "smooth" });
               }}
               close={() => setAdding(false)}
            />
         )}
      </div>
   );
}
