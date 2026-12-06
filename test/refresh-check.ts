/**
 * Simulates the whole 2026 season against the real freshness rules.
 *
 *   npm run check:refresh
 *
 * For every session of every completed round it checks that practice and
 * sprint qualifying never request a sheet, while qualifying, the sprint and
 * the race do exactly when the bundle predates the session, and stop once the
 * session's sheet is settled. It also covers partial sheets, late sheets,
 * missing qualifying times and the newest-race retry window.
 */
import calendar from "../public/data.json";
import sheetData from "../public/details.json";
import { coveredThrough, needsSheetRefresh, sheetFor } from "../src/app/freshness";
import type { ResultsBundle } from "../src/data/details";
import { orderFromLaps } from "../src/data/live";
import { deriveSegmentTimes, formatLapTime, segmentSizes, type TimedLap } from "../src/data/quali-times";
import type { SeasonData } from "../src/types";

const data = calendar as unknown as SeasonData;
const full = sheetData as unknown as ResultsBundle;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const clone = (): ResultsBundle => JSON.parse(JSON.stringify(full)) as ResultsBundle;
const iso = (time: number): string => new Date(time).toISOString();

let checks = 0;
const seen = { practice: 0, "sprint-qualifying": 0, qualifying: 0, sprint: 0, race: 0 };
const failures: string[] = [];
function expect(label: string, actual: boolean, want: boolean): void {
  checks += 1;
  if (actual !== want) failures.push(`${label}: got ${actual}, want ${want}`);
}

function expectEqual<T>(label: string, actual: T, want: T): void {
  checks += 1;
  if (actual !== want) failures.push(`${label}: got ${JSON.stringify(actual)}, want ${JSON.stringify(want)}`);
}

function without(round: number, key: "races" | "sprints" | "qualifying"): ResultsBundle {
  const bundle = clone();
  delete bundle[key][round];
  if (key === "qualifying") delete bundle.poles[round];
  return bundle;
}

/** End of the race, i.e. the last session of the weekend. */
function raceEnd(race: SeasonData["races"][number]): number {
  const raceSession = race.sessions[race.sessions.length - 1];
  return Date.parse(raceSession.start) + raceSession.minutes * MIN;
}

for (const race of data.races) {
  if (race.round > data.round) continue;
  for (const session of race.sessions) {
    const start = Date.parse(session.start);
    const end = start + session.minutes * MIN;
    const key = sheetFor(session.type);
    const tag = `R${race.round} ${session.name}`;
    seen[session.type] += 1;

    if (!key) {
      // Practices and sprint qualifying publish no classification: the app
      // must not download sheets because of them, before or during the session.
      const before = clone();
      before.fetchedAt = iso(start - 10 * MIN);
      expect(`${tag} start (no sheet)`, needsSheetRefresh(before, data, end + MIN), false);

      const during = clone();
      during.fetchedAt = iso(start + 5 * MIN);
      expect(`${tag} mid-session (no sheet)`, needsSheetRefresh(during, data, end - 5 * MIN), false);
      continue;
    }

    const missing = without(race.round, key);
    missing.fetchedAt = iso(start - 10 * MIN);
    expect(`${tag} after session`, needsSheetRefresh(missing, data, end + MIN), true);

    // A sheet fetched before the chequered flag can still be partial.
    const partial = clone();
    partial.fetchedAt = iso(start + 5 * MIN);
    expect(`${tag} fetched mid-session`, needsSheetRefresh(partial, data, end - 5 * MIN), true);

    const settled = clone();
    settled.fetchedAt = iso(end + MIN);
    // The "settled" checks only make sense for a round whose sheet the fixture
    // already contains; a missing sheet is covered by the window tests below.
    if (settled[key][race.round]?.length) {
      expect(`${tag} settled`, needsSheetRefresh(settled, data, end + 2 * MIN), false);
      expect(`${tag} next tick`, needsSheetRefresh(settled, data, end + 10 * MIN), false);
    }
  }
}

/**
 * Newest round the bundled data actually has a race sheet for. The live data
 * file can lag the calendar by a few minutes after a race, and the window tests
 * need a round that is genuinely settled.
 */
const latest = data.races
  .filter((race) => full.races[race.round]?.length)
  .sort((a, b) => b.round - a.round)[0];
if (!latest) throw new Error("No completed race in the bundled data");
const latestEnd = raceEnd(latest);

// The window tests only look at rounds that were completed by the simulated
// date, so the next Grand Prix weekend cannot mask the branch under test.
const throughLatest = {
  ...data,
  round: latest.round,
  races: data.races.filter((race) => race.round <= latest.round),
};

// The newest Grand Prix is retried hourly for a week if its sheet is missing.
const latestMissing = without(latest.round, "races");
latestMissing.fetchedAt = iso(latestEnd + HOUR);
expect("latest race missing after 2 days", needsSheetRefresh(latestMissing, throughLatest, latestEnd + 2 * DAY), true);
expect("latest race missing after 8 days", needsSheetRefresh(latestMissing, throughLatest, latestEnd + 8 * DAY), false);

// Older missing races only retry for a day, so a permanent API gap does not
// download the whole season forever.
const older = data.races.find((race) => race.round === Math.max(1, data.round - 2));
if (!older) throw new Error("No older race");
const olderEnd = raceEnd(older);
const olderMissing = without(older.round, "races");
olderMissing.fetchedAt = iso(olderEnd + HOUR);
expect("older race missing after 2 days", needsSheetRefresh(olderMissing, throughLatest, olderEnd + 2 * DAY), false);

// A bundle that only reaches the previous round is always refreshed.
const newestCovered = coveredThrough(full);
const previousOnly = clone();
for (const key of ["races", "sprints", "qualifying"] as const) {
  delete previousOnly[key][newestCovered];
}
delete previousOnly.poles[newestCovered];
expect("bundle covers an older round", coveredThrough(previousOnly) < newestCovered, true);

// A session that ran before the standings caught up (qualifying on Saturday,
// the standings still on the previous round) keeps asking for its sheet for a
// day, so the weekend itself shows the classification.
const aheadRound = data.round + 1;
const aheadRace = data.races.find((race) => race.round === aheadRound);
const aheadQuali = aheadRace?.sessions.find((session) => session.type === "qualifying");
if (aheadRace && aheadQuali) {
  const qStart = Date.parse(aheadQuali.start);
  const qEnd = qStart + aheadQuali.minutes * MIN;
  const aheadMissing = without(aheadRound, "qualifying");
  aheadMissing.fetchedAt = iso(qEnd + HOUR);
  // Drop the Grand Prix session so only the qualifying rule is under test.
  const aheadData: SeasonData = {
    ...data,
    races: data.races.map((race) =>
      race.round === aheadRound
        ? { ...race, sessions: race.sessions.filter((session) => session.type !== "race") }
        : race,
    ),
  };
  expect("round ahead: qualifying missing 5 h after the session", needsSheetRefresh(aheadMissing, aheadData, qEnd + 5 * HOUR), true);
  expect("round ahead: qualifying missing after 2 days", needsSheetRefresh(aheadMissing, aheadData, qEnd + 2 * DAY), false);
}

// Qualifying positions can arrive hours before the lap times; that keeps
// retrying hourly for a day, then stops.
const noTimes = clone();
const qualiSession = latest.sessions.find((session) => session.type === "qualifying");
if (!qualiSession) throw new Error("Latest race has no qualifying");
const qualiStart = Date.parse(qualiSession.start);
const qualiEnd = qualiStart + qualiSession.minutes * MIN;
noTimes.qualifying[latest.round] = noTimes.qualifying[latest.round].map((row) => ({
  ...row,
  q1: "",
  q2: "",
  q3: "",
}));
noTimes.fetchedAt = iso(qualiEnd + 2 * HOUR);
expect("qualifying without times (4 h)", needsSheetRefresh(noTimes, throughLatest, qualiEnd + 4 * HOUR), true);
const afterRace = latestEnd + HOUR;
noTimes.fetchedAt = iso(afterRace);
expect(
  "qualifying without times (25 h)",
  needsSheetRefresh(noTimes, throughLatest, Math.max(qualiEnd + 25 * HOUR, afterRace + 2 * HOUR)),
  false,
);

// An empty bundle can never look settled.
expect("empty fetchedAt", needsSheetRefresh({ ...clone(), fetchedAt: "" }, data, Date.now()), true);

/* ------------------------------------------------------------- live order */

// Three laps, three cars: the gaps must follow the summed lap times and the
// order must follow the last published position.
const liveDirectory = new Map([
  ["a", { code: "AAA", name: "A", teamId: "t1", team: "T1" }],
  ["b", { code: "BBB", name: "B", teamId: "t2", team: "T2" }],
  ["c", { code: "CCC", name: "C", teamId: "t3", team: "T3" }],
]);
const liveLaps = [
  { number: "1", Timings: [
    { driverId: "a", position: "1", time: "1:30.000" },
    { driverId: "b", position: "2", time: "1:30.500" },
    { driverId: "c", position: "3", time: "1:31.000" },
  ] },
  { number: "2", Timings: [
    { driverId: "a", position: "1", time: "1:30.000" },
    { driverId: "b", position: "2", time: "1:30.500" },
    { driverId: "c", position: "3", time: "1:31.000" },
  ] },
  { number: "3", Timings: [
    { driverId: "a", position: "1", time: "1:30.000" },
    { driverId: "c", position: "2", time: "1:30.500" },
    { driverId: "b", position: "3", time: "1:31.000" },
  ] },
];
const live = orderFromLaps(liveLaps, liveDirectory);
expectEqual("live laps counted", live.lap, 3);
expectEqual("live order follows positions", live.drivers.map((d) => d.code).join(","), "AAA,CCC,BBB");
expectEqual("live leader gap", live.drivers[0].gap, 0);
// Gaps are cumulative: the leader has three laps at 90 s, C lost 0.5 s on the
// first two laps and B lost 0.5 s on the first two and 1 s on the last.
expectEqual("live P2 gap", Number(live.drivers[1].gap.toFixed(3)), 2.5);
expectEqual("live P3 gap", Number(live.drivers[2].gap.toFixed(3)), 2);
expect("live nobody lapped", live.drivers.some((d) => d.lapped), false);

// A driver a lap down is flagged instead of showing an enormous gap.
const lappedLaps = [
  { number: "1", Timings: [
    { driverId: "a", position: "1", time: "1:00.000" },
    { driverId: "b", position: "2", time: "1:00.000" },
  ] },
  { number: "2", Timings: [
    { driverId: "a", position: "1", time: "1:00.000" },
    { driverId: "b", position: "2", time: "2:40.000" },
  ] },
];
const lapped = orderFromLaps(lappedLaps, liveDirectory);
expect("live lapped flag", lapped.drivers.find((d) => d.code === "BBB")!.lapped, true);

/* ------------------------------------------------------------------ quali */

// Q1/Q2/Q3 rebuilt from lap data when the timing feed omits the times. The
// simulated session has a red flag in Q1 and another in Q3, so the segment
// split cannot rely on a fixed clock.
const start = Date.parse("2026-05-01T13:00:00Z");
const end = start + 60 * MIN;
const laps: TimedLap[] = [];
const codes = new Map<number, string>();
for (let car = 1; car <= 22; car += 1) codes.set(car, "C" + String(car).padStart(2, "0"));

// Q1: 22 cars, split by a red flag between the 11th and 12th car.
for (let car = 1; car <= 22; car += 1) {
  const at = car <= 11
    ? start + car * 20_000
    : start + 12 * MIN + (car - 11) * 20_000;
  laps.push({ at, driver: car, seconds: 80 + car / 10 });
}
// Q2: the top 16.
for (let car = 1; car <= 16; car += 1) {
  laps.push({ at: start + 24 * MIN + car * 15_000, driver: car, seconds: 79 + car / 10 });
}
// Q3: the top 10, split by a second red flag.
for (let car = 1; car <= 10; car += 1) {
  const at = car <= 5
    ? start + 44 * MIN + car * 20_000
    : start + 53 * MIN + (car - 5) * 15_000;
  laps.push({ at, driver: car, seconds: 78 + car / 10 });
}

const derived = deriveSegmentTimes(laps, codes, start, end, 22);
for (let car = 1; car <= 22; car += 1) {
  const row = derived.get("C" + String(car).padStart(2, "0"));
  expectEqual(`car ${car} Q1`, row?.q1 ?? "", formatLapTime(80 + car / 10));
  expectEqual(`car ${car} Q2`, row?.q2 ?? "", car <= 16 ? formatLapTime(79 + car / 10) : "");
  expectEqual(`car ${car} Q3`, row?.q3 ?? "", car <= 10 ? formatLapTime(78 + car / 10) : "");
}
expectEqual("derived pole time", derived.get("C01")?.q3 ?? "", "1:18.100");
expectEqual("segment sizes (22 cars)", JSON.stringify(segmentSizes(22)), JSON.stringify({ q2: 16, q3: 10 }));
expectEqual("segment sizes (20 cars)", JSON.stringify(segmentSizes(20)), JSON.stringify({ q2: 15, q3: 10 }));
expectEqual("lap time below a minute", formatLapTime(59.999), "0:59.999");

// A session without two clear breaks must not invent a split.
const oneRun = laps.filter((lap) => lap.at < start + 10 * MIN);
expectEqual("no breaks -> no times", deriveSegmentTimes(oneRun, codes, start, end, 22).size, 0);

const report = { season: data.season, completedRound: data.round, sessions: seen, checks, failures };
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exitCode = 1;
