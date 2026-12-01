import type {
  JolpicaQualifyingResult,
  JolpicaRace,
  JolpicaRaceTableResponse,
  JolpicaResult,
} from "./jolpica";
import { getJson } from "./jolpica";
import { fillQualifyingTimes } from "./openf1";
import type { RaceResult, SeasonData } from "../types";

/** Everything the Results view needs beyond the championship standings. */
export interface ResultsBundle {
  season: string;
  fetchedAt: string;
  /** Round -> race classification, ascending by position. */
  races: Record<number, RaceResult[]>;
  /** Round -> sprint classification, when that weekend had a sprint. */
  sprints: Record<number, RaceResult[]>;
  /** Round -> qualifying classification with Q1/Q2/Q3 times. */
  qualifying: Record<number, QualifyingRow[]>;
  /** Round -> pole sitter's driver code. */
  poles: Record<number, string>;
}

export interface QualifyingRow {
  pos: number;
  code: string;
  driver: string;
  teamId: string;
  team: string;
  q1: string;
  q2: string;
  q3: string;
}

/** A downloaded bundle plus whether every section actually came from the API. */
export interface ResultsFetch {
  bundle: ResultsBundle;
  /** False when at least one section was reused because its download failed. */
  complete: boolean;
}

const PAGE = 100;
/** Small pause between page requests; Jolpica rejects bursts. */
const PAGE_DELAY = 700;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Network drops, rate limits and gateway errors are all worth a retry. */
function isRetryable(message: string): boolean {
  return (
    message.includes("429") ||
    /HTTP 5\d\d/.test(message) ||
    /failed to fetch|networkerror|load failed|network request failed|timed? ?out/i.test(message)
  );
}

async function getPage<T>(path: string, signal: AbortSignal, attempt = 0): Promise<T> {
  try {
    return await getJson<T>(path, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof Error ? error.message : "";
    if (attempt >= 4 || !isRetryable(message)) throw error;
    // Jolpica asks bursts to back off; the delay grows with every attempt and
    // a little jitter keeps several tabs from retrying in lockstep.
    const delay = Math.min(8000, 1500 * 2 ** attempt);
    await sleep(delay + Math.random() * 600);
    return getPage<T>(path, signal, attempt + 1);
  }
}

/**
 * Jolpica silently caps a page at 100 result rows, so a full season needs
 * offset pagination. The first page also reveals the total row count.
 */
async function fetchAllPages(path: string, signal: AbortSignal): Promise<JolpicaRace[]> {
  const first = await getPage<JolpicaRaceTableResponse>(
    path + "?limit=" + PAGE + "&offset=0",
    signal,
  );
  const firstRaces = first.MRData?.RaceTable?.Races ?? [];
  const total = Number(first.MRData?.total ?? 0);
  const pages = Math.max(1, Math.ceil(total / PAGE));

  const out = firstRaces.slice();
  for (let page = 1; page < pages; page += 1) {
    await sleep(PAGE_DELAY);
    const response = await getPage<JolpicaRaceTableResponse>(
      path + "?limit=" + PAGE + "&offset=" + page * PAGE,
      signal,
    );
    out.push(...(response.MRData?.RaceTable?.Races ?? []));
  }
  return out;
}

/** Runs one download and reports a transient failure instead of throwing. */
async function optionalSection<T>(
  load: () => Promise<T>,
  label: string,
  signal: AbortSignal,
): Promise<T | undefined> {
  try {
    return await load();
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn("[F1] Keeping the earlier " + label + ":", error);
    return undefined;
  }
}

function timeText(result: JolpicaResult): string {
  const raw = result.Time?.time;
  if (!raw) return result.status || "—";
  // The API omits the unit on gaps, e.g. "+5.515".
  return raw.startsWith("+") ? raw + "s" : raw;
}

function toRow(result: JolpicaResult): RaceResult {
  return {
    pos: Number(result.position) || 0,
    code: result.Driver.code || "",
    driver: (result.Driver.givenName + " " + result.Driver.familyName).trim(),
    teamId: result.Constructor.constructorId,
    team: result.Constructor.name,
    grid: Number(result.grid) || 0,
    laps: Number(result.laps) || 0,
    status: result.status || "Finished",
    time: timeText(result),
    points: Number(result.points) || 0,
    fastestLap: result.FastestLap?.rank === "1",
    fastestLapTime: result.FastestLap?.Time?.time || "",
    fastestLapLap: Number(result.FastestLap?.lap) || 0,
  };
}

/**
 * A round can be split across a page boundary, so the two partial sheets are
 * joined by finishing position. Positions never repeat within a classification.
 */
function collectByRound<R extends { pos: number }>(
  races: JolpicaRace[],
  rowsOf: (race: JolpicaRace) => R[],
): Record<number, R[]> {
  const buckets = new Map<number, Map<number, R>>();

  for (const race of races) {
    const round = Number(race.round) || 0;
    const rows = rowsOf(race);
    if (!rows.length || !round) continue;
    let bucket = buckets.get(round);
    if (!bucket) {
      bucket = new Map<number, R>();
      buckets.set(round, bucket);
    }
    for (const row of rows) {
      if (row.pos && !bucket.has(row.pos)) bucket.set(row.pos, row);
    }
  }

  const map: Record<number, R[]> = {};
  for (const [round, bucket] of buckets) {
    map[round] = [...bucket.values()].sort((a, b) => a.pos - b.pos);
  }
  return map;
}

function qualifyingRows(race: JolpicaRace): QualifyingRow[] {
  return (race.QualifyingResults ?? []).map((row: JolpicaQualifyingResult) => ({
    pos: Number(row.position) || 0,
    code: row.Driver.code || "",
    driver: (row.Driver.givenName + " " + row.Driver.familyName).trim(),
    teamId: row.Constructor.constructorId,
    team: row.Constructor.name,
    q1: row.Q1 || "",
    q2: row.Q2 || "",
    q3: row.Q3 || "",
  }));
}

function polesByRound(qualifying: Record<number, QualifyingRow[]>): Record<number, string> {
  const map: Record<number, string> = {};
  for (const [round, rows] of Object.entries(qualifying)) {
    const pole = rows.find((row) => row.pos === 1);
    if (pole?.code) map[Number(round)] = pole.code;
  }
  return map;
}

/**
 * Post-session rulings the published classification does not carry. At Las
 * Vegas 2026 Antonelli's fastest Q3 lap was deleted, so the official pole is
 * Verstappen's (formula1.com pole positions, and Verstappen started from P1)
 * even though Jolpica still lists Antonelli first in the qualifying sheet.
 */
const POLE_FIXES: Record<string, Record<number, string>> = {
  "2026": { 21: "VER" },
};

/**
 * Fetches and normalises every completed classification of the season.
 *
 * The three sections are downloaded independently: a rate-limited or dropped
 * response used to discard the whole download, which also emptied the pole
 * tally whenever only the qualifying pages failed. Each failed section now
 * keeps the copy from `previous`, so a transient error can never replace good
 * statistics with blanks.
 */
export async function fetchResultsBundle(
  season: string,
  signal: AbortSignal,
  previous?: ResultsBundle | null,
  data?: SeasonData,
): Promise<ResultsFetch> {
  const resultRaces = await optionalSection(
    () => fetchAllPages("/current/results.json", signal),
    "race sheets",
    signal,
  );
  // An empty table means the API has nothing to add (and, mid-season, is far
  // more likely a glitch than a season without races), so keep what we have.
  const usableRaces = resultRaces && resultRaces.length ? resultRaces : null;
  if (!usableRaces && !previous) {
    throw new Error("Race results could not be loaded");
  }

  const sprintRaces = await optionalSection(
    () => fetchAllPages("/current/sprint.json", signal),
    "sprint sheets",
    signal,
  );

  // Qualifying only powers pole counts and the Q1/Q2/Q3 sheet, so the rest of
  // the Results view still works without it.
  const qualifyingRaces = await optionalSection(
    () => fetchAllPages("/current/qualifying.json", signal),
    "qualifying sheets",
    signal,
  );

  const races = usableRaces
    ? collectByRound(usableRaces, (race) => (race.Results ?? []).map(toRow))
    : previous?.races ?? {};
  const sprints = sprintRaces && sprintRaces.length
    ? collectByRound(sprintRaces, (race) => (race.SprintResults ?? []).map(toRow))
    : previous?.sprints ?? {};
  const qualifying = qualifyingRaces && qualifyingRaces.length
    ? collectByRound(qualifyingRaces, qualifyingRows)
    : previous?.qualifying ?? {};
  // Jolpica sometimes lists the qualifying order with empty Q1/Q2/Q3 fields.
  // OpenF1's lap log can restore those times; a failure here is non-fatal.
  if (data) await fillQualifyingTimes(qualifying, data, signal);
  const poles = { ...polesByRound(qualifying), ...(POLE_FIXES[season] || {}) };

  return {
    bundle: {
      season,
      fetchedAt: new Date().toISOString(),
      races,
      sprints,
      qualifying,
      poles,
    },
    complete: Boolean(usableRaces && sprintRaces && qualifyingRaces),
  };
}