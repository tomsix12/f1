/**
 * Rebuilds Q1/Q2/Q3 times from raw lap data when the timing feed publishes
 * positions without lap times.
 *
 * Jolpica occasionally lists a qualifying classification with every Q1/Q2/Q3
 * field empty while formula1.com already shows the times. OpenF1 records each
 * lap separately and allows cross-origin requests, so the three segments can be
 * recovered from its data.
 *
 * A qualifying session is split into three runs by short breaks, and the
 * number of cars still lapping drops in a known way: every car runs in Q1, the
 * fastest 16 remain in Q2 (22-car grid) and 10 in Q3. The breaks are found by
 * scanning the gaps between timed laps and scoring the candidate splits with
 * those car counts and the regulation segment lengths (18/15/12 minutes). Red
 * flags stretch a segment, so the lengths are only used as a tie-breaker.
 */

export interface TimedLap {
  /** Lap start, epoch milliseconds. */
  at: number;
  /** OpenF1 driver number. */
  driver: number;
  /** Lap time in seconds. */
  seconds: number;
}

export interface SegmentTimes {
  q1: string;
  q2: string;
  q3: string;
}

const MIN = 60_000;
/** Anything shorter than this is traffic, not a break between segments. */
const MIN_BREAK = 150_000;
const EXPECTED = [18, 15, 12];
const MIN_SPAN = [8, 6, 4];

/** Formats seconds as the M:SS.mmm used by the timing sheets. */
export function formatLapTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return minutes + ":" + rest.toFixed(3).padStart(6, "0");
}

/** Cars still running in the later segments, based on the grid size. */
export function segmentSizes(cars: number): { q2: number; q3: number } {
  const eliminated = Math.max(1, Math.round(cars / 4));
  const q2 = Math.max(1, cars - eliminated);
  const q3 = Math.min(10, Math.max(1, q2 - eliminated));
  return { q2, q3 };
}

function driverCount(laps: TimedLap[], from: number, to: number): number {
  const seen = new Set<number>();
  for (const lap of laps) if (lap.at >= from && lap.at < to) seen.add(lap.driver);
  return seen.size;
}

function spanMinutes(from: number, to: number): number {
  return (to - from) / MIN;
}

interface Split {
  start: number;
  b1: number;
  b2: number;
  end: number;
  score: number;
}

/**
 * Picks the two breaks that start Q2 and Q3. Returns null when the laps do not
 * contain two plausible breaks, so the sheet keeps “—” instead of inventing
 * times.
 */
export function segmentSplit(
  laps: TimedLap[],
  sessionStart: number,
  sessionEnd: number,
  cars: number,
): Split | null {
  if (laps.length < 10 || cars < 4) return null;
  const sorted = laps.slice().sort((a, b) => a.at - b.at);
  const breaks: number[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].at - sorted[i - 1].at >= MIN_BREAK) breaks.push(sorted[i].at);
  }
  if (breaks.length < 2) return null;

  const { q2, q3 } = segmentSizes(cars);
  const start = Math.min(sessionStart, sorted[0].at);
  const end = Math.max(sessionEnd, sorted[sorted.length - 1].at);
  let best: Split | null = null;

  for (let i = 0; i < breaks.length - 1; i += 1) {
    for (let j = i + 1; j < breaks.length; j += 1) {
      const b1 = breaks[i];
      const b2 = breaks[j];
      if (b2 - b1 < 2 * MIN) continue;

      const spans = [spanMinutes(start, b1), spanMinutes(b1, b2), spanMinutes(b2, end)];
      const counts = [
        driverCount(sorted, start, b1),
        driverCount(sorted, b1, b2),
        driverCount(sorted, b2, end),
      ];
      let score =
        Math.abs(counts[1] - q2) * 12 +
        Math.abs(counts[2] - q3) * 12;
      for (let k = 0; k < 3; k += 1) {
        score += Math.abs(spans[k] - EXPECTED[k]);
        if (spans[k] < MIN_SPAN[k]) score += 40;
      }
      // A split that cannot cover every car is wrong even if it scores well.
      if (counts[0] < cars) score += 60;

      if (!best || score < best.score) {
        best = { start, b1, b2, end, score };
      }
    }
  }
  return best;
}

/** Best lap of every driver in each of the three segments, keyed by car code. */
export function deriveSegmentTimes(
  laps: TimedLap[],
  codes: Map<number, string>,
  sessionStart: number,
  sessionEnd: number,
  cars: number,
): Map<string, SegmentTimes> {
  const split = segmentSplit(laps, sessionStart, sessionEnd, cars);
  if (!split) return new Map();

  const windows = [
    [split.start, split.b1],
    [split.b1, split.b2],
    [split.b2, split.end],
  ] as const;
  const best = new Map<string, [number | null, number | null, number | null]>();

  for (const lap of laps) {
    const code = codes.get(lap.driver);
    if (!code) continue;
    let row = best.get(code);
    if (!row) {
      row = [null, null, null];
      best.set(code, row);
    }
    for (let i = 0; i < 3; i += 1) {
      if (lap.at < windows[i][0] || lap.at >= windows[i][1]) continue;
      const current = row[i];
      if (current === null || lap.seconds < current) row[i] = lap.seconds;
    }
  }

  const out = new Map<string, SegmentTimes>();
  for (const [code, row] of best) {
    const times: SegmentTimes = {
      q1: row[0] === null ? "" : formatLapTime(row[0]),
      q2: row[1] === null ? "" : formatLapTime(row[1]),
      q3: row[2] === null ? "" : formatLapTime(row[2]),
    };
    if (times.q1 || times.q2 || times.q3) out.set(code, times);
  }
  return out;
}
