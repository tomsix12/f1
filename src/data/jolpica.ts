import { API_BASE } from "../config";

/** Raw shapes returned by the Jolpica F1 API (Ergast-compatible). */

export interface JolpicaSessionSlot {
  date: string;
  time?: string;
}

export interface JolpicaResult {
  position?: string;
  positionText?: string;
  points?: string;
  grid?: string;
  laps?: string;
  Driver: {
    givenName: string;
    familyName: string;
    code?: string;
    permanentNumber?: string;
    nationality?: string;
  };
  Constructor: {
    constructorId: string;
    name: string;
  };
  Time?: { time?: string; millis?: string };
  status?: string;
  FastestLap?: {
    rank?: string;
    lap?: string;
    Time?: { time?: string };
  };
}

export interface JolpicaRace {
  round: string;
  raceName: string;
  date: string;
  time?: string;
  Circuit?: {
    circuitName?: string;
    Location?: {
      locality?: string;
      country?: string;
    };
  };
  FirstPractice?: JolpicaSessionSlot;
  SecondPractice?: JolpicaSessionSlot;
  ThirdPractice?: JolpicaSessionSlot;
  SprintQualifying?: JolpicaSessionSlot;
  Sprint?: JolpicaSessionSlot;
  Qualifying?: JolpicaSessionSlot;
  Results?: JolpicaResult[];
  SprintResults?: JolpicaResult[];
  QualifyingResults?: JolpicaQualifyingResult[];
}

export interface JolpicaQualifyingResult {
  position?: string;
  Driver: {
    givenName: string;
    familyName: string;
    code?: string;
  };
  Constructor: {
    constructorId: string;
    name: string;
  };
  Q1?: string;
  Q2?: string;
  Q3?: string;
}

export interface JolpicaRaceTableResponse {
  MRData?: {
    total?: string;
    limit?: string;
    offset?: string;
    RaceTable?: {
      season?: string;
      round?: string;
      Races?: JolpicaRace[];
    };
  };
}

export interface JolpicaDriverStanding {
  position: string;
  points: string;
  wins: string;
  Driver: {
    givenName: string;
    familyName: string;
    code?: string;
    permanentNumber?: string;
    nationality?: string;
  };
  Constructors?: Array<{
    constructorId: string;
    name: string;
  }>;
}

export interface JolpicaConstructorStanding {
  position: string;
  points: string;
  wins: string;
  Constructor: {
    constructorId: string;
    name: string;
  };
}

export interface JolpicaStandingsResponse {
  MRData?: {
    StandingsTable?: {
      StandingsLists?: Array<{
        round?: string;
        DriverStandings?: JolpicaDriverStanding[];
        ConstructorStandings?: JolpicaConstructorStanding[];
      }>;
    };
  };
}

/**
 * Jolpica allows about four requests per second. The page fires its four
 * summary endpoints together, and a download that starts at the same moment
 * used to push that burst over the limit. A 429 is answered without CORS
 * headers, so the browser only reports "Failed to fetch" and the old code
 * treated it as fatal. Reserving a start slot for every request keeps the
 * whole app below the limit, whichever function is fetching.
 */
const REQUEST_GAP_MS = 350;
let nextSlot = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSlot(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + REQUEST_GAP_MS;
  if (slot > now) await sleep(slot - now);
}

/** Failures worth retrying: rate limits, server hiccups and dropped networks. */
function isTransient(message: string): boolean {
  return /HTTP 429|HTTP 5\d\d|failed to fetch|networkerror|load failed|network request failed|timed? ?out/i.test(
    message,
  );
}

/**
 * One automatic retry for a transient failure is enough here; the result
 * sheets add their own longer backoff on top. The abort signal always wins so
 * a timed-out refresh stops retrying immediately.
 */
export async function getJson<T>(
  path: string,
  signal: AbortSignal,
  attempt = 0,
): Promise<T> {
  await waitForSlot();
  try {
    const response = await fetch(API_BASE + path, {
      cache: "no-store",
      signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      const error = new Error("HTTP " + response.status + " for " + path);
      if (!signal.aborted && attempt < 1 && (response.status === 429 || response.status >= 500)) {
        await sleep(1500);
        return getJson<T>(path, signal, attempt + 1);
      }
      throw error;
    }
    return (await response.json()) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!signal.aborted && attempt < 1 && isTransient(message)) {
      await sleep(1500);
      return getJson<T>(path, signal, attempt + 1);
    }
    throw error;
  }
}