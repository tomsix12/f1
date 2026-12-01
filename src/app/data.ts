import { FETCH_TIMEOUT, FALLBACK_DETAILS, FALLBACK_FILE } from "../config";
import { fetchResultsBundle } from "../data/details";
import type { ResultsBundle } from "../data/details";
import type {
  JolpicaRaceTableResponse,
  JolpicaStandingsResponse,
} from "../data/jolpica";
import { getJson } from "../data/jolpica";
import { normalize } from "../data/normalize";
import snapshot from "../data/snapshot.json";
import { sessionsOf } from "../lib/format";
import type { SeasonData, SessionType } from "../types";
import { cache, detailsCache } from "../lib/storage";
import { RESULTS_EVENT } from "./events";
import { announce, renderAll } from "./render";
import { signature, state, useData, validData } from "./state";
import { renderFooter } from "../ui/footer";

/** Bundled last-resort snapshot, used when even data.json cannot be fetched. */
const BOOTSTRAP: unknown = snapshot;

/** Result sheets are larger than the standings, so they get a longer budget. */
const DETAILS_TIMEOUT = 120_000;
/** One quick retry after a failed download, then a slower one; the tick covers the rest. */
const DETAILS_RETRY_MS = 90_000;
const DETAILS_RETRY_LONG_MS = 5 * 60_000;

async function loadFallback(): Promise<void> {
  if (state.data) return;

  try {
    const response = await fetch(FALLBACK_FILE, { cache: "no-store" });
    if (response.ok) {
      const data: unknown = await response.json();
      if (validData(data)) {
        useData(data, "file");
        return;
      }
    }
  } catch (error) {
    console.warn("[F1] data.json fallback unavailable:", error);
  }

  if (validData(BOOTSTRAP)) useData(BOOTSTRAP, "sample");
}

/**
 * Fetches all four summary endpoints, normalises them and re-renders only when
 * the payload actually changed. Failed requests keep the last known data
 * visible and flag it as stale.
 */
export async function refresh(): Promise<void> {
  if (state.loading) return;
  state.loading = true;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

  try {
    const [calendar, winners, drivers, teams] = await Promise.all([
      getJson<JolpicaRaceTableResponse>("/current.json", controller.signal),
      getJson<JolpicaRaceTableResponse>("/current/results/1.json?limit=100", controller.signal),
      getJson<JolpicaStandingsResponse>("/current/driverstandings.json?limit=100", controller.signal),
      getJson<JolpicaStandingsResponse>("/current/constructorstandings.json?limit=100", controller.signal),
    ]);

    const data = normalize(calendar, winners, drivers, teams);
    const sig = signature(data);

    state.data = data;
    state.savedAt = Date.now();
    state.lastFetch = Date.now();
    state.source = "live";
    state.stale = false;
    cache.write(state.savedAt, data);

    if (sig !== state.sig) {
      state.sig = sig;
      renderAll();
      announce("Data updated.");
    } else {
      renderFooter();
    }

    // The full classifications are only needed by the Results view, so they
    // are fetched once per completed round instead of on every tick.
    void ensureDetails();
  } catch (error) {
    console.warn("[F1] Live data refresh failed:", error);
    if (!state.data) {
      await loadFallback();
      if (state.data) {
        state.sig = signature(state.data);
        renderAll();
      }
    }
    state.stale = true;
    announce(state.data ? "Offline. Showing the last known data." : "Data is unavailable right now.");
    void ensureDetails();
  } finally {
    clearTimeout(timer);
    state.loading = false;
    state.lastAttempt = Date.now();
    renderFooter();
  }
}

/** Last resort: the copy of the sheets published with the page. */
async function loadDetailsFallback(season: string): Promise<ResultsBundle | null> {
  try {
    const response = await fetch(FALLBACK_DETAILS, { cache: "no-store" });
    if (!response.ok) return null;
    const bundle = (await response.json()) as ResultsBundle | null;
    if (!bundle || !bundle.races || typeof bundle.races !== "object") return null;
    return {
      season: bundle.season || season,
      fetchedAt: bundle.fetchedAt || "",
      races: bundle.races,
      sprints: bundle.sprints || {},
      qualifying: bundle.qualifying || {},
      poles: bundle.poles || {},
    };
  } catch {
    return null;
  }
}

type SheetKey = "races" | "sprints" | "qualifying";

/** Only these sessions publish a classification the Results view shows. */
function sheetFor(type: SessionType): SheetKey | null {
  if (type === "qualifying") return "qualifying";
  if (type === "sprint") return "sprints";
  if (type === "race") return "races";
  return null;
}

/** Highest round covered by any sheet, i.e. how far the bundle reaches. */
function coveredThrough(bundle: ResultsBundle): number {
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
const SHEET_WATCH_MS = 2 * 60 * 60 * 1000;
/** After that, keep checking once an hour for a day (late sheets and times). */
const LATE_WATCH_MS = 24 * 60 * 60 * 1000;
const LATE_RETRY_MS = 60 * 60 * 1000;
/** The newest completed Grand Prix is retried for a week if its sheet is missing. */
const LATEST_WATCH_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * True when the bundle no longer reflects the calendar: a session ran after
 * the last fetch, a sheet was fetched before its session ended (so it may be
 * partial), or a recent session still has no sheet because the API lagged.
 * Practice and sprint qualifying carry no classification of their own, so
 * they never force a download. This is what makes the statistics and the
 * pole tally update after qualifying or a sprint instead of waiting for the
 * Grand Prix to finish.
 */
function needsSheetRefresh(bundle: ResultsBundle, data: SeasonData): boolean {
  const fetched = Date.parse(bundle.fetchedAt) || 0;
  if (!fetched) return true;
  const now = Date.now();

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
        if (now - fetched <= LATE_RETRY_MS) continue;
        if (now - start < LATE_WATCH_MS) return true;
        // A completed Grand Prix must always end up with a race sheet, so the
        // newest one keeps retrying hourly for a week (failed download, API
        // outage, or a page that sat untouched for days).
        if (race.round === data.round && now - start < LATEST_WATCH_MS) return true;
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

/** A failed download is retried sooner than the next ten-minute tick. */
let detailsRetryTimer: number | null = null;
let detailsRetries = 0;
/** True while the last bundle reused a section because its download failed. */
let detailsIncomplete = false;

/**
 * Loads the race, sprint and qualifying sheets. The bundle is reused while it
 * covers the same completed round and every session's sheet is settled, so
 * repeat visits stay cheap but a new classification still appears within one
 * refresh tick.
 */
export async function ensureDetails(force = false): Promise<void> {
  if (state.detailsLoading || !state.data) return;

  const data = state.data;
  if (!force && !detailsIncomplete && state.details && state.details.season === data.season) {
    if (coveredThrough(state.details) >= data.round && !needsSheetRefresh(state.details, data)) return;
  }

  // Opening the view repeatedly must not hammer the API while a sheet is
  // still settling; the ten-minute refresh tick is unaffected.
  const now = Date.now();
  if (!force && state.detailsAttempt && now - state.detailsAttempt < 60_000) return;
  state.detailsAttempt = now;

  state.detailsLoading = true;
  document.dispatchEvent(new Event(RESULTS_EVENT));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DETAILS_TIMEOUT);
  const previous = state.details?.season === data.season ? state.details : null;

  try {
    const { bundle, complete } = await fetchResultsBundle(data.season, controller.signal, previous);
    if (!state.data || state.data.season !== data.season) return;
    // A reused section keeps the older timestamp, so a later page load still
    // knows the bundle is not fully fresh and keeps retrying.
    if (!complete && previous) bundle.fetchedAt = previous.fetchedAt;
    state.details = bundle;
    state.detailsError = "";
    detailsCache.write(bundle);
    detailsIncomplete = !complete;
    if (complete) clearDetailsRetry();
    else scheduleDetailsRetry();
  } catch (error) {
    console.warn("[F1] Result sheets unavailable:", error);
    detailsIncomplete = true;
    if (!state.details) {
      const fallback = await loadDetailsFallback(data.season);
      if (fallback) {
        state.details = fallback;
        detailsCache.write(fallback);
      } else {
        state.detailsError = "Result sheets could not be loaded.";
      }
    }
    scheduleDetailsRetry();
  } finally {
    clearTimeout(timer);
    state.detailsLoading = false;
    document.dispatchEvent(new Event(RESULTS_EVENT));
  }
}

function clearDetailsRetry(): void {
  detailsRetries = 0;
  if (detailsRetryTimer !== null) {
    window.clearTimeout(detailsRetryTimer);
    detailsRetryTimer = null;
  }
}

function scheduleDetailsRetry(): void {
  if (detailsRetryTimer !== null || detailsRetries >= 2) return;
  const delay = detailsRetries === 0 ? DETAILS_RETRY_MS : DETAILS_RETRY_LONG_MS;
  detailsRetries += 1;
  detailsRetryTimer = window.setTimeout(() => {
    detailsRetryTimer = null;
    void ensureDetails(true);
  }, delay);
}
