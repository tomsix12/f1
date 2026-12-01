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
    expect(`${tag} settled`, needsSheetRefresh(settled, data, end + 2 * MIN), false);
    expect(`${tag} next tick`, needsSheetRefresh(settled, data, end + 10 * MIN), false);
  }
}

const latest = data.races.find((race) => race.round === data.round);
if (!latest) throw new Error("No race for the completed round");
const latestEnd = raceEnd(latest);

// The window tests only look at rounds that were completed by the simulated
// date, so the next Grand Prix weekend cannot mask the branch under test.
const throughLatest = { ...data, races: data.races.filter((race) => race.round <= data.round) };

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
const previousOnly = clone();
delete previousOnly.races[latest.round];
delete previousOnly.qualifying[latest.round];
delete previousOnly.poles[latest.round];
expect("bundle covers an older round", coveredThrough(previousOnly) < data.round, true);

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

const report = { season: data.season, completedRound: data.round, sessions: seen, checks, failures };
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exitCode = 1;
