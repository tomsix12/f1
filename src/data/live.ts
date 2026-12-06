import type { SeasonData } from "../types";
import { getJson } from "./jolpica";

/**
 * Live race data for the Live view.
 *
 * Jolpica publishes each lap with every driver's position and lap time, which
 * is enough to rebuild the running order and the gap to the leader while a race
 * is on. It lags the television feed by a minute or two, so the view is honest
 * about being unofficial and estimated.
 */

interface LapsResponse {
  MRData?: {
    total?: string;
    RaceTable?: {
      Races?: Array<{
        round: string;
        Laps?: Array<{
          number: string;
          Timings?: Array<{ driverId: string; position: string; time: string }>;
        }>;
      }>;
    };
  };
}

interface StandingsResponse {
  MRData?: {
    StandingsTable?: {
      StandingsLists?: Array<{
        DriverStandings?: Array<{
          Driver: { driverId?: string; code?: string; givenName: string; familyName: string };
          Constructors?: Array<{ constructorId: string; name: string }>;
        }>;
      }>;
    };
  };
}

export interface LiveDriver {
  code: string;
  name: string;
  teamId: string;
  team: string;
  pos: number;
  laps: number;
  /** Seconds behind the leader; 0 for the leader. */
  gap: number;
  /** True when the driver is a lap or more down. */
  lapped: boolean;
  lastLap: number;
}

export interface LiveOrder {
  round: number;
  lap: number;
  totalLaps: number;
  drivers: LiveDriver[];
  fetchedAt: number;
  /** True when the order comes from the grid, not from lap timing. */
  provisional?: boolean;
  /** True when the order is the official final classification. */
  final?: boolean;
}

/** "1:28.430" → 88.43 */
function lapSeconds(value: string): number {
  const parts = String(value || "").split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(value) || 0;
}

async function driverDirectory(
  season: string,
  signal: AbortSignal,
): Promise<Map<string, { code: string; name: string; teamId: string; team: string }>> {
  const payload = await getJson<StandingsResponse>(
    "/" + season + "/driverstandings.json?limit=100",
    signal,
  );
  const list = payload.MRData?.StandingsTable?.StandingsLists?.[0]?.DriverStandings ?? [];
  const map = new Map<string, { code: string; name: string; teamId: string; team: string }>();
  for (const entry of list) {
    const id = entry.Driver.driverId;
    if (!id) continue;
    const team = entry.Constructors?.[entry.Constructors.length - 1];
    map.set(id, {
      code: (entry.Driver.code || "").toUpperCase(),
      name: (entry.Driver.givenName + " " + entry.Driver.familyName).trim(),
      teamId: team?.constructorId || "",
      team: team?.name || "",
    });
  }
  return map;
}

export interface LapEntry {
  number: string;
  Timings: Array<{ driverId: string; position: string; time: string }>;
}

export interface DriverInfo {
  code: string;
  name: string;
  teamId: string;
  team: string;
}

/**
 * Turns published laps into a running order. Pure so the arithmetic can be
 * tested without the network: positions come from the last lap each driver
 * completed, gaps from the sum of their lap times against the leader's.
 */
export function orderFromLaps(
  laps: LapEntry[],
  directory: Map<string, DriverInfo>,
): { lap: number; drivers: LiveDriver[] } {
  const totals = new Map<string, { total: number; laps: number; pos: number; lastLap: number }>();
  let latestLap = 0;

  for (const lap of laps) {
    const number = Number(lap.number) || 0;
    latestLap = Math.max(latestLap, number);
    for (const timing of lap.Timings) {
      const entry = totals.get(timing.driverId) || { total: 0, laps: 0, pos: 99, lastLap: 0 };
      entry.total += lapSeconds(timing.time);
      entry.laps = number;
      entry.lastLap = lapSeconds(timing.time);
      entry.pos = Number(timing.position) || entry.pos;
      totals.set(timing.driverId, entry);
    }
  }

  const leader = [...totals.entries()].reduce<{ id: string; total: number } | null>((best, [id, entry]) => {
    if (entry.pos !== 1) return best;
    if (!best || entry.total < best.total) return { id, total: entry.total };
    return best;
  }, null);

  const leaderTotal = leader?.total ?? Math.min(...[...totals.values()].map((entry) => entry.total));

  const drivers: LiveDriver[] = [];
  for (const [id, entry] of totals) {
    const info = directory.get(id);
    if (!info?.code) continue;
    const gap = entry.total - leaderTotal;
    drivers.push({
      code: info.code,
      name: info.name,
      teamId: info.teamId,
      team: info.team,
      pos: entry.pos,
      laps: entry.laps,
      gap: Math.max(0, gap),
      lapped: gap > 90,
      lastLap: entry.lastLap,
    });
  }
  drivers.sort((a, b) => a.pos - b.pos || a.gap - b.gap);

  return { lap: latestLap, drivers };
}

/** Every lap of a round, paged: Jolpica caps a response at 100 timings. */
async function lapsOf(
  season: string,
  round: number,
  signal: AbortSignal,
): Promise<LapEntry[]> {
  const laps: LapEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let total = Infinity;

  for (let page = 0; page < 24 && offset < total; page += 1) {
    const payload = await getJson<LapsResponse>(
      "/" + season + "/" + round + "/laps.json?limit=100&offset=" + offset,
      signal,
    );
    total = Number(payload.MRData?.total || 0);
    const races = payload.MRData?.RaceTable?.Races ?? [];
    for (const race of races) {
      for (const lap of race.Laps ?? []) {
        if (seen.has(lap.number)) continue;
        seen.add(lap.number);
        laps.push({ number: lap.number, Timings: lap.Timings ?? [] });
      }
    }
    if (!races.length) break;
    offset += 100;
    if (!Number.isFinite(total)) break;
  }

  return laps.sort((a, b) => Number(a.number) - Number(b.number));
}

/**
 * Builds the running order of a round from its published laps. Returns null
 * when the race has no lap data yet.
 */
export async function fetchLiveOrder(
  data: SeasonData,
  round: number,
  signal: AbortSignal,
): Promise<LiveOrder | null> {
  const [directory, laps] = await Promise.all([
    driverDirectory(data.season, signal),
    lapsOf(data.season, round, signal),
  ]);
  if (!laps.length) return null;

  const { lap, drivers } = orderFromLaps(laps, directory);
  if (!drivers.length) return null;

  return {
    round,
    lap,
    totalLaps: lap,
    drivers,
    fetchedAt: Date.now(),
  };
}
