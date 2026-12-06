import type { SeasonData } from "../types";
import type { QualifyingRow } from "./details";
import { deriveSegmentTimes, formatLapTime, type SegmentTimes, type TimedLap } from "./quali-times";

/**
 * Fills Q1/Q2/Q3 lap times from OpenF1 when Jolpica publishes the qualifying
 * order without them.
 *
 * OpenF1 (api.openf1.org) records every lap of every session and answers with
 * `Access-Control-Allow-Origin: *`, so the browser can read it directly. It is
 * only used as a supplement: Jolpica remains the source of the classification,
 * and a failure here never blocks the rest of the results download.
 */

interface OpenF1Session {
  session_key: number;
  session_name: string;
  date_start: string;
  date_end: string;
  year: number;
  country_name: string;
  location: string;
}

interface OpenF1Lap {
  driver_number: number;
  date_start: string | null;
  lap_duration: number | null;
}

interface OpenF1Driver {
  driver_number: number;
  name_acronym: string;
  full_name?: string;
  team_name?: string;
}

/** The official classification of a session, published within minutes. */
interface OpenF1SessionResult {
  position: number | null;
  driver_number: number;
  duration: number[] | string | null;
}

const BASE = "https://api.openf1.org/v1";
/** OpenF1 allows a few requests per second; keep a slot between them. */
const REQUEST_GAP_MS = 500;
const SESSION_TTL_MS = 30 * 60_000;

let nextSlot = 0;
/** Set once OpenF1 answers 401/403: it needs an account for live data now. */
let unavailable = false;
let sessionCache: { season: string; at: number; sessions: OpenF1Session[] } | null = null;
const timeCache = new Map<number, { at: number; times: Map<string, SegmentTimes> }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransient(message: string): boolean {
  return /429|HTTP 5\d\d|failed to fetch|networkerror|load failed|network request failed|timed? ?out/i.test(
    message,
  );
}

async function getJson<T>(path: string, signal: AbortSignal, attempt = 0): Promise<T> {
  if (unavailable) throw new Error("OpenF1 is unavailable");
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + REQUEST_GAP_MS;
  if (slot > now) await sleep(slot - now);

  try {
    const response = await fetch(BASE + path, {
      cache: "no-store",
      signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      // OpenF1 now requires an account for live data: stop asking this session
      // instead of warning on every refresh tick.
      if (response.status === 401 || response.status === 403) {
        unavailable = true;
        throw new Error("OpenF1 needs an account (HTTP " + response.status + ")");
      }
      const error = new Error("HTTP " + response.status + " for " + path);
      if (!signal.aborted && attempt < 2 && (response.status === 429 || response.status >= 500)) {
        await sleep(1200 * 2 ** attempt + Math.random() * 400);
        return getJson<T>(path, signal, attempt + 1);
      }
      throw error;
    }
    return (await response.json()) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!signal.aborted && !unavailable && attempt < 2 && isTransient(message)) {
      await sleep(1200 * 2 ** attempt + Math.random() * 400);
      return getJson<T>(path, signal, attempt + 1);
    }
    throw error;
  }
}

async function sessionsOf(season: string, signal: AbortSignal): Promise<OpenF1Session[]> {
  const now = Date.now();
  if (sessionCache && sessionCache.season === season && now - sessionCache.at < SESSION_TTL_MS) {
    return sessionCache.sessions;
  }
  const list = await getJson<OpenF1Session[]>("/sessions?year=" + season + "&session_name=Qualifying", signal);
  sessionCache = { season, at: now, sessions: list };
  return list;
}

/** Matches the calendar's qualifying slot to the OpenF1 session. */
function matchSession(
  sessions: OpenF1Session[],
  sessionStart: string,
  raceName: string,
): OpenF1Session | undefined {
  const start = Date.parse(sessionStart);
  if (Number.isFinite(start)) {
    const close = sessions.filter((s) => Math.abs(Date.parse(s.date_start) - start) < 10 * 60_000);
    if (close.length) return close[0];
  }
  // The calendar and OpenF1 can quote a session a few minutes apart; fall back
  // to the country name ("Qatar Grand Prix" -> "Qatar").
  const country = raceName.replace(/\s+Grand\s+Prix.*$/i, "").trim().toLowerCase();
  return sessions.find(
    (s) =>
      s.country_name.toLowerCase() === country ||
      country.includes(s.country_name.toLowerCase()) ||
      s.location.toLowerCase().includes(country),
  );
}

async function timesFor(
  session: OpenF1Session,
  cars: number,
  signal: AbortSignal,
): Promise<Map<string, SegmentTimes>> {
  const cached = timeCache.get(session.session_key);
  if (cached && Date.now() - cached.at < SESSION_TTL_MS) return cached.times;

  const [laps, drivers] = await Promise.all([
    getJson<OpenF1Lap[]>("/laps?session_key=" + session.session_key, signal),
    getJson<OpenF1Driver[]>("/drivers?session_key=" + session.session_key, signal),
  ]);
  const timed: TimedLap[] = [];
  for (const lap of laps) {
    if (!lap.date_start || !lap.lap_duration) continue;
    const at = Date.parse(lap.date_start);
    if (Number.isFinite(at)) timed.push({ at, driver: lap.driver_number, seconds: lap.lap_duration });
  }
  const codes = new Map(drivers.map((driver) => [driver.driver_number, driver.name_acronym]));
  const times = deriveSegmentTimes(
    timed,
    codes,
    Date.parse(session.date_start),
    Date.parse(session.date_end),
    cars,
  );
  timeCache.set(session.session_key, { at: Date.now(), times });
  return times;
}

/** Last attempt per round, so a session whose results are not ready yet is not
    polled on every refresh tick. */
const sheetAttempt = new Map<number, number>();
const SHEET_RETRY_MS = 3 * 60_000;
/** Results appear a few minutes after the session ends. */
const RESULTS_DELAY_MS = 5 * 60_000;

/** [84.544, 84.11] → ["1:24.544", "1:24.110"] */
function segmentTimes(raw: OpenF1SessionResult["duration"]): string[] {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.trim().split(/\s+/).filter(Boolean).map(Number)
      : [];
  return values.map((value) => formatLapTime(Number(value)));
}

/**
 * Builds a qualifying sheet from OpenF1 for a session Jolpica has not
 * published yet (or publishes late). This is what lets the page show a
 * qualifying classification on the weekend itself, without waiting for the
 * next data deploy: OpenF1 already has the official order and Q1–Q3 times.
 */
async function sheetFromSession(
  session: OpenF1Session,
  data: SeasonData,
  signal: AbortSignal,
): Promise<QualifyingRow[]> {
  const [results, drivers] = await Promise.all([
    getJson<OpenF1SessionResult[]>("/session_result?session_key=" + session.session_key, signal),
    getJson<OpenF1Driver[]>("/drivers?session_key=" + session.session_key, signal),
  ]);

  const info = new Map<number, OpenF1Driver>();
  for (const driver of drivers || []) info.set(driver.driver_number, driver);
  const standings = new Map((data.drivers || []).map((driver) => [driver.code, driver]));

  return (Array.isArray(results) ? results : [])
    .filter((row) => Number(row.position) > 0)
    .sort((a, b) => Number(a.position) - Number(b.position))
    .map((row) => {
      const driver = info.get(Number(row.driver_number));
      const code = String(driver?.name_acronym || "").toUpperCase();
      const standing = standings.get(code);
      const [q1 = "", q2 = "", q3 = ""] = segmentTimes(row.duration);
      return {
        pos: Number(row.position) || 0,
        code,
        driver: standing?.name || driver?.full_name || code,
        teamId: standing?.teamId || "",
        team: standing?.team || driver?.team_name || "",
        q1,
        q2,
        q3,
      };
    })
    .filter((row) => row.code);
}

/**
 * Adds qualifying sheets that Jolpica has not published yet. Only completed
 * sessions of the current or previous round are considered, existing sheets
 * are never replaced, and a failed lookup is retried after a few minutes.
 * Returns true when a sheet was added.
 */
export async function fillMissingQualifying(
  qualifying: Record<number, QualifyingRow[]>,
  poles: Record<number, string>,
  data: SeasonData,
  signal: AbortSignal,
): Promise<boolean> {
  const now = Date.now();
  let changed = false;
  let sessions: OpenF1Session[] | null = null;

  for (const race of data.races) {
    if (race.round < data.round - 1) continue;
    if (qualifying[race.round]?.length) continue;
    const slot = race.sessions.find((entry) => entry.type === "qualifying");
    if (!slot) continue;
    const start = Date.parse(slot.start);
    if (!Number.isFinite(start) || start + RESULTS_DELAY_MS > now) continue;
    if (now - (sheetAttempt.get(race.round) || 0) < SHEET_RETRY_MS) continue;

    try {
      if (!sessions) sessions = await sessionsOf(data.season, signal);
      if (!sessions.length) return changed;
      const session = matchSession(sessions, slot.start, race.name);
      if (!session) continue;
      if (Date.parse(session.date_start) + RESULTS_DELAY_MS > now) continue;

      sheetAttempt.set(race.round, now);
      const rows = await sheetFromSession(session, data, signal);
      if (rows.length < 2) continue;
      qualifying[race.round] = rows;
      const pole = rows.find((row) => row.pos === 1);
      if (pole?.code) poles[race.round] = pole.code;
      changed = true;
    } catch (error) {
      if (signal.aborted) return changed;
      console.warn("[F1] Qualifying sheet could not be read from OpenF1 for round " + race.round + ":", error);
    }
  }

  return changed;
}

/**
 * Fills the times on sheets that arrived with positions but no lap times.
 * Existing values are never overwritten.
 */
export async function fillQualifyingTimes(
  qualifying: Record<number, QualifyingRow[]>,
  data: SeasonData,
  signal: AbortSignal,
): Promise<void> {
  const targets = Object.entries(qualifying).filter(
    ([, rows]) => rows.length > 0 && rows.every((row) => !row.q1 && !row.q2 && !row.q3),
  );
  if (!targets.length) return;

  try {
    const sessions = await sessionsOf(data.season, signal);
    if (!sessions.length) return;

    for (const [roundText, rows] of targets) {
      if (signal.aborted) return;
      const round = Number(roundText);
      const race = data.races.find((entry) => entry.round === round);
      const slot = race?.sessions.find((entry) => entry.type === "qualifying");
      if (!race || !slot) continue;

      const session = matchSession(sessions, slot.start, race.name);
      if (!session) continue;

      try {
        const times = await timesFor(session, rows.length, signal);
        for (const row of rows) {
          const filled = times.get(row.code);
          if (!filled) continue;
          if (!row.q1 && filled.q1) row.q1 = filled.q1;
          if (!row.q2 && filled.q2) row.q2 = filled.q2;
          if (!row.q3 && filled.q3) row.q3 = filled.q3;
        }
      } catch (error) {
        if (signal.aborted) return;
        console.warn("[F1] Qualifying times could not be completed for round " + round + ":", error);
      }
    }
  } catch (error) {
    // A supplement must never take the Jolpica download down with it.
    if (!signal.aborted) console.warn("[F1] Qualifying times unavailable:", error);
  }
}
