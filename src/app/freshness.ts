import type { ResultsBundle } from "../data/details";
import { sessionsOf } from "../lib/format";
import type { SeasonData, SessionType } from "../types";

/** Result sheets the Results view shows; practices publish no classification. */
export type SheetKey = "races" | "sprints" | "qualifying";

/** Only these sessions publish a classification the Results view shows. */
export function sheetFor(type: SessionType): SheetKey | null {
  if (type === "qualifying") return "qualifying";
  if (type === "sprint") return "sprints";
  if (type === "race") return "races";
  return null;
}

/** Highest round covered by any sheet, i.e. how far the bundle reaches. */
export function coveredThrough(bundle: ResultsBundle): number {
  const rounds = [
    ...Object.keys(bundle.races),
    ...Object.keys(bundle.sprints),
    ...Object.keys(bundle.qualifying),
  ]
    .map(Number)
    .filter(Number.isFinite);
  return rounds.length ? Math.max(...rounds) : 0;
}

/** Keep watching a session this long in case the API publishes its sheet late. */
export const SHEET_WATCH_MS = 2 * 60 * 60 * 1000;
/** After that, keep checking once an hour for a day (late sheets and times). */
export const LATE_WATCH_MS = 24 * 60 * 60 * 1000;
export const LATE_RETRY_MS = 60 * 60 * 1000;
/** The newest completed Grand Prix is retried for a week if its sheet is missing. */
export const LATEST_WATCH_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * True while a session is running or has just finished, when a fresh
 * classification is likely to appear at any moment. The page checks the API
 * once a minute inside this window instead of waiting for the ten-minute tick.
 */
export function inHotWindow(data: SeasonData, now = Date.now()): boolean {
  for (const race of data.races) {
    for (const session of sessionsOf(race)) {
      const start = Date.parse(session.start);
      if (Number.isNaN(start)) continue;
      const end = start + Math.max(0, session.minutes || 0) * 60_000;
      if (now >= start - 5 * 60_000 && now <= end + 45 * 60_000) return true;
    }
  }
  return false;
}

/**
 * True when the bundle no longer reflects the calendar: a session ran after
 * the last fetch, a sheet was fetched before its session ended (so it may be
 * partial), or a recent session still has no sheet because the API lagged.
 * Practice and sprint qualifying carry no classification of their own, so
 * they never force a download. This is what makes the statistics and the
 * pole tally update after qualifying or a sprint instead of waiting for the
 * Grand Prix to finish.
 *
 * `now` is injectable so the full season can be simulated in a test.
 */
export function needsSheetRefresh(
  bundle: ResultsBundle,
  data: SeasonData,
  now = Date.now(),
): boolean {
  const fetched = Date.parse(bundle.fetchedAt) || 0;
  if (!fetched) return true;

  for (const race of data.races) {
    for (const session of sessionsOf(race)) {
      const key = sheetFor(session.type);
      if (!key) continue;
      const start = Date.parse(session.start);
      if (Number.isNaN(start) || start > now) continue;

      const end = start + Math.max(0, session.minutes || 0) * 60_000;
      const rows = bundle[key][race.round];
      if (!rows?.length) {
        // No sheet for a session that has already run. Download it whenever
        // the bundle predates the session end, retry on every tick just after
        // it, then once an hour for a day in case the API publishes late.
        if (fetched < end) return true;
        if (now - start < SHEET_WATCH_MS) return true;
        // The newest round must always end up with a sheet: a completed Grand
        // Prix is retried for a week, and a round whose session ran before the
        // standings caught up (qualifying on Saturday, race on Sunday) for a
        // day. This is what makes a session show up on the weekend itself.
        const newestWindow =
          race.round === data.round ? LATEST_WATCH_MS : race.round > data.round ? LATE_WATCH_MS : 0;
        if (newestWindow && now - start < newestWindow) return true;
        if (now - fetched <= LATE_RETRY_MS) continue;
        if (now - start < LATE_WATCH_MS) return true;
        continue;
      }
      // Fetched mid-session: the sheet can still grow until the session ends.
      if (fetched < end) return true;
      // Qualifying sometimes arrives with positions first and the lap times
      // hours later, so keep checking once an hour until the times show up.
      if (key === "qualifying" && now - start < LATE_WATCH_MS && now - fetched > LATE_RETRY_MS) {
        const sheet = bundle.qualifying[race.round];
        if (sheet?.length && !sheet.some((row) => row.q1 || row.q2 || row.q3)) return true;
      }
    }
  }
  return false;
}
