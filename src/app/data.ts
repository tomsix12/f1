import { FETCH_TIMEOUT, FALLBACK_DETAILS, FALLBACK_FILE } from "../config";
import { fetchResultsBundle } from "../data/details";
import type { ResultsBundle } from "../data/details";
import type {
  JolpicaRaceTableResponse,
  JolpicaStandingsResponse,
} from "../data/jolpica";
import { getJson } from "../data/jolpica";
import { normalize } from "../data/normalize";
import { fillMissingQualifying, fillQualifyingTimes } from "../data/openf1";
import snapshot from "../data/snapshot.json";
import { cache, detailsCache } from "../lib/storage";
import { RESULTS_EVENT } from "./events";
import { coveredThrough, needsSheetRefresh } from "./freshness";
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
    // Jolpica's winner list lags its calendar. When a classification is already
    // loaded, take the winner from it so a finished Grand Prix never looks
    // unraced just because the summary endpoints are behind.
    state.data = data;
    patchWinners();
    patchStandings();
    const sig = signature(state.data);

    state.savedAt = Date.now();
    state.lastFetch = Date.now();
    state.source = "live";
    state.stale = false;
    cache.write(state.savedAt, state.data);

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

/**
 * Copies winners from the loaded classification into the summary data. The
 * calendar and the winner list come from different endpoints and the winner
 * list lags behind, which would leave a finished Grand Prix looking unraced on
 * the schedule. Returns true when something changed.
 */
function patchWinners(): boolean {
  const data = state.data;
  const bundle = state.details;
  if (!data || !bundle || bundle.season !== data.season) return false;

  let changed = false;
  for (const race of data.races) {
    if (race.winner) continue;
    const rows = bundle.races[race.round];
    if (!rows?.length) continue;
    const win = rows.find((row) => row.pos === 1) || rows[0];
    if (!win?.code) continue;
    race.winner = {
      driver: win.driver,
      code: win.code,
      teamId: win.teamId,
      team: win.team,
      result: win.time || win.status || "Finished",
    };
    changed = true;
  }
  if (changed) state.sig = signature(data);
  return changed;
}

/**
 * Recomputes the championship tables from the loaded classifications when the
 * standings endpoint is behind. Points only come from races and sprints, so the
 * sheets are enough; this keeps "Season points", positions and wins correct on
 * the Sunday of a Grand Prix instead of waiting for the API.
 */
function patchStandings(): boolean {
  const data = state.data;
  const bundle = state.details;
  if (!data || !bundle || bundle.season !== data.season) return false;

  // The horizon comes from the sheets, not from `data.round`: Jolpica's
  // standings can lag the calendar by a round, and the classification is the
  // more recent source. A sheet only exists once its session has finished.
  const sheetRounds = [
    ...Object.keys(bundle.races),
    ...Object.keys(bundle.sprints),
  ]
    .map(Number)
    .filter((round) => Number.isFinite(round) && bundle.races[round]?.length);
  if (!sheetRounds.length) return false;
  const horizon = Math.max(...sheetRounds);

  // Every round up to the horizon needs a race sheet, otherwise a gap would
  // make the totals smaller than the official ones.
  const missing = data.races.filter(
    (race) => race.round <= horizon && !bundle.races[race.round]?.length,
  );
  if (missing.length) return false;

  const points = new Map<string, number>();
  const wins = new Map<string, number>();
  for (const driver of data.drivers) points.set(driver.code, 0);

  const add = (rows: { code: string; points: number; pos: number }[]) => {
    for (const row of rows) {
      if (!row.code) continue;
      points.set(row.code, (points.get(row.code) || 0) + (Number(row.points) || 0));
      if (row.pos === 1) wins.set(row.code, (wins.get(row.code) || 0) + 1);
    }
  };
  for (const [round, rows] of Object.entries(bundle.races)) {
    if (Number(round) <= horizon) add(rows);
  }
  for (const [round, rows] of Object.entries(bundle.sprints)) {
    if (Number(round) <= horizon) add(rows);
  }

  let changed = false;
  const ordered = data.drivers
    .map((driver) => ({
      driver,
      points: points.get(driver.code) ?? driver.points,
      wins: wins.get(driver.code) ?? driver.wins,
    }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.driver.pos - b.driver.pos);

  ordered.forEach((entry, index) => {
    if (entry.driver.points !== entry.points || entry.driver.pos !== index + 1) changed = true;
    entry.driver.points = entry.points;
    entry.driver.pos = index + 1;
    entry.driver.wins = entry.wins;
  });
  data.drivers.splice(0, data.drivers.length, ...ordered.map((entry) => entry.driver));

  const teamPoints = new Map<string, number>();
  const teamWins = new Map<string, number>();
  // Constructor points are attributed per race row, not by the driver's
  // current team: a mid-season switch would otherwise move a whole season's
  // points to the wrong constructor.
  const addTeams = (rows: { teamId: string; points: number; pos: number }[]) => {
    for (const row of rows) {
      if (!row.teamId) continue;
      teamPoints.set(row.teamId, (teamPoints.get(row.teamId) || 0) + (Number(row.points) || 0));
      if (row.pos === 1) teamWins.set(row.teamId, (teamWins.get(row.teamId) || 0) + 1);
    }
  };
  for (const [round, rows] of Object.entries(bundle.races)) {
    if (Number(round) <= data.round) addTeams(rows);
  }
  for (const [round, rows] of Object.entries(bundle.sprints)) {
    if (Number(round) <= data.round) addTeams(rows);
  }

  const teams = data.teams
    .map((team) => ({
      team,
      points: teamPoints.get(team.id) ?? team.points,
      wins: teamWins.get(team.id) ?? team.wins,
    }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.team.pos - b.team.pos);

  teams.forEach((entry, index) => {
    if (entry.team.points !== entry.points || entry.team.pos !== index + 1) changed = true;
    entry.team.points = entry.points;
    entry.team.pos = index + 1;
    entry.team.wins = entry.wins;
  });
  data.teams.splice(0, data.teams.length, ...teams.map((entry) => entry.team));

  if (changed) state.sig = signature(data);
  return changed;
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

/** A failed download is retried sooner than the next ten-minute tick. */
let detailsRetryTimer: number | null = null;
let detailsRetries = 0;
/** True while the last bundle reused a section because its download failed. */
let detailsIncomplete = false;
/** Last time the published sheets file was consulted for missing sections. */
let lastPublishedCheck = 0;

/** A sheet whose positions arrived with no lap times at all. */
function hasBlankQualifying(bundle: ResultsBundle): boolean {
  return Object.values(bundle.qualifying).some(
    (rows) => rows.length > 0 && rows.every((row) => !row.q1 && !row.q2 && !row.q3),
  );
}

function hasLapTimes(rows: ResultsBundle["qualifying"][number] | undefined): boolean {
  return Boolean(rows?.some((row) => row.q1 || row.q2 || row.q3));
}

/**
 * Fills sections the live API has not published yet from details.json, which
 * the scheduled refresh job rebuilds every few minutes (Jolpica plus OpenF1).
 * Only gaps are filled: a live classification is never replaced, and a
 * qualifying sheet without lap times is upgraded when the file has them.
 * Returns true when the bundle changed.
 */
async function mergePublishedSheets(bundle: ResultsBundle, season: string): Promise<boolean> {
  const now = Date.now();
  if (now - lastPublishedCheck < 5 * 60_000) return false;
  lastPublishedCheck = now;

  const file = await loadDetailsFallback(season);
  if (!file) return false;

  let changed = false;
  for (const [key, rows] of Object.entries(file.races)) {
    const round = Number(key);
    if (!bundle.races[round]?.length && rows.length) {
      bundle.races[round] = rows;
      changed = true;
    }
  }
  for (const [key, rows] of Object.entries(file.sprints)) {
    const round = Number(key);
    if (!bundle.sprints[round]?.length && rows.length) {
      bundle.sprints[round] = rows;
      changed = true;
    }
  }
  for (const [key, rows] of Object.entries(file.qualifying)) {
    const round = Number(key);
    const live = bundle.qualifying[round];
    if (!live?.length && rows.length) {
      bundle.qualifying[round] = rows;
      changed = true;
    } else if (!hasLapTimes(live) && hasLapTimes(rows)) {
      bundle.qualifying[round] = rows;
      changed = true;
    }
  }
  for (const [key, code] of Object.entries(file.poles)) {
    const round = Number(key);
    if (!bundle.poles[round] && code) {
      bundle.poles[round] = code;
      changed = true;
    }
  }

  if (!changed) return false;
  if (Date.parse(file.fetchedAt) > Date.parse(bundle.fetchedAt)) {
    bundle.fetchedAt = file.fetchedAt;
  }
  console.info("[F1] Filled missing sheets from the published data file.");
  return true;
}

/** One completion attempt every ten minutes is enough; the tick runs anyway. */
const QUALI_FILL_RETRY_MS = 10 * 60_000;
let lastQualiFill = 0;

/**
 * Restores Q1/Q2/Q3 times on a bundle that is already cached. Jolpica can
 * publish the qualifying order without the lap times, and the sheet then sits
 * at “—” forever because the bundle looks settled. OpenF1 fills the gaps
 * without re-downloading the season.
 */
function fillBlankQualifying(): void {
  const bundle = state.details;
  const data = state.data;
  if (!bundle || !data || bundle.season !== data.season || state.detailsLoading) return;
  if (!hasBlankQualifying(bundle)) return;
  const now = Date.now();
  if (now - lastQualiFill < QUALI_FILL_RETRY_MS) return;
  lastQualiFill = now;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 60_000);
  const before = JSON.stringify(bundle.qualifying);
  void fillQualifyingTimes(bundle.qualifying, data, controller.signal)
    .then(() => {
      if (state.details !== bundle) return;
      if (JSON.stringify(bundle.qualifying) === before) return;
      detailsCache.write(bundle);
      document.dispatchEvent(new Event(RESULTS_EVENT));
    })
    .catch((error) => console.warn("[F1] Qualifying times could not be completed:", error))
    .finally(() => window.clearTimeout(timer));
}

/**
 * Loads the race, sprint and qualifying sheets. The bundle is reused while it
 * covers the same completed round and every session's sheet is settled, so
 * repeat visits stay cheap but a new classification still appears within one
 * refresh tick.
 */
export async function ensureDetails(force = false): Promise<void> {
  if (state.detailsLoading || !state.data) return;

  const data = state.data;

  // First visit (or a new season): show the sheets the site already serves
  // before touching the network, so the classification is on screen at once
  // instead of waiting for a download that can take a minute on a race
  // weekend. A stale file still triggers the live download below.
  if (!state.details || state.details.season !== data.season) {
    const published = await loadDetailsFallback(data.season);
    if (published && state.data === data) {
      state.details = published;
      detailsCache.write(published);
      document.dispatchEvent(new Event(RESULTS_EVENT));
    }
  }

  if (!force && !detailsIncomplete && state.details && state.details.season === data.season) {
    if (coveredThrough(state.details) >= data.round && !needsSheetRefresh(state.details, data)) {
      // A cached bundle can still be behind the published file (a qualifying
      // sheet Jolpica lags on), so top it up here instead of waiting for the
      // next full download. OpenF1 supplies a sheet the API has not published.
      const patchedWinner = patchWinners();
      const patchedTable = patchStandings();
      if (patchedWinner || patchedTable) renderAll();
      const cached = state.details;
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 60_000);
      void (async () => {
        try {
          const merged = await mergePublishedSheets(cached, data.season);
          const filled = await fillMissingQualifying(
            cached.qualifying,
            cached.poles,
            data,
            controller.signal,
          );
          if (!merged && !filled) return;
          if (state.details !== cached) return;
          detailsCache.write(cached);
          const patchedWinner = patchWinners();
          const patchedTable = patchStandings();
          if (patchedWinner || patchedTable) renderAll();
          document.dispatchEvent(new Event(RESULTS_EVENT));
        } catch (error) {
          if (!controller.signal.aborted) {
            console.warn("[F1] Published sheets could not be merged:", error);
          }
        } finally {
          window.clearTimeout(timer);
          fillBlankQualifying();
        }
      })();
      return;
    }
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
    const { bundle, complete } = await fetchResultsBundle(data.season, controller.signal, previous, data);
    if (!state.data || state.data.season !== data.season) return;
    // A reused section keeps the older timestamp, so a later page load still
    // knows the bundle is not fully fresh and keeps retrying.
    if (!complete && previous) bundle.fetchedAt = previous.fetchedAt;
    // The scheduled job publishes sheets (including OpenF1 qualifying) sooner
    // than the live API sometimes does, so fill anything still missing. When
    // even that is behind, OpenF1 itself supplies the newest qualifying.
    await mergePublishedSheets(bundle, data.season);
    await fillMissingQualifying(bundle.qualifying, bundle.poles, data, controller.signal);
    state.details = bundle;
    state.detailsError = "";
    detailsCache.write(bundle);
    detailsIncomplete = !complete;
    // The schedule shows a winner as soon as a classification exists, even
    // while the summary endpoints still report the previous round.
    const patched = patchWinners();
    const standing = patchStandings();
    if (patched || standing) renderAll();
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
