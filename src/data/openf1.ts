import type { SeasonData } from "../types";
import type { QualifyingRow } from "./details";
import { deriveSegmentTimes, type SegmentTimes, type TimedLap } from "./quali-times";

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
}

const BASE = "https://api.openf1.org/v1";
/** OpenF1 allows a few requests per second; keep a slot between them. */
const REQUEST_GAP_MS = 500;
const SESSION_TTL_MS = 30 * 60_000;

let nextSlot = 0;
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
    if (!signal.aborted && attempt < 2 && isTransient(message)) {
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
