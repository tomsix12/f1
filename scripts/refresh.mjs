/**
 * Rebuilds every data file the static site serves.
 *
 *   node scripts/refresh.mjs      (or: npm run refresh)
 *
 * 1. public/data.json    — calendar, winners and standings (Jolpica)
 * 2. public/details.json — race, sprint and qualifying sheets (Jolpica)
 * 3. the newest qualifying sheet from OpenF1 when Jolpica lags behind
 * 4. the copies in the repository root, which is what the static host serves
 *
 * A failing step keeps the previous file, so a partial outage never blanks the
 * site. Sheets that were already published are never dropped when a later
 * download comes back incomplete. The scheduled GitHub Actions workflow runs
 * this every ten minutes.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const detailsPath = `${root}public/details.json`;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** Re-adds sheets that were published before but are missing from a new file. */
function keepPublishedSheets(before) {
  if (!before) return;
  const after = readJson(detailsPath);
  if (!after) return;

  let changed = false;
  for (const key of ["races", "sprints", "qualifying"]) {
    const old = before[key] || {};
    const next = after[key] || {};
    for (const [round, rows] of Object.entries(old)) {
      if (!rows?.length) continue;
      if (!next[round]?.length) {
        next[round] = rows;
        changed = true;
      }
    }
    after[key] = next;
  }
  for (const [round, code] of Object.entries(before.poles || {})) {
    if (!after.poles[round] && code) {
      after.poles[round] = code;
      changed = true;
    }
  }

  if (changed) {
    writeFileSync(detailsPath, JSON.stringify(after), "utf8");
    console.warn("[refresh] restored sheets that the new download dropped");
  }
}

/**
 * Copies winners from the classification into data.json. Jolpica's winner list
 * lags its calendar by a while, which would leave a finished Grand Prix looking
 * like it has no result on the schedule.
 */
function fillWinners() {
  const data = readJson(`${root}public/data.json`);
  const details = readJson(detailsPath);
  if (!data || !details) return;

  let changed = false;
  for (const race of data.races || []) {
    if (race.winner) continue;
    const rows = details.races?.[race.round];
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

  if (changed) {
    writeFileSync(`${root}public/data.json`, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    console.log("[refresh] filled the newest winners from the classification");
  }
}

const previousDetails = readJson(detailsPath);

const steps = [
  ["fetch-data.mjs", true],
  ["fetch-details.mjs", true],
  // Official classification for a round Jolpica has not published yet.
  ["fetch-f1com-results.mjs", false],
  // Optional: OpenF1 only fills a gap Jolpica has not published yet.
  ["fetch-openf1-quali.mjs", false],
];

let failed = false;
for (const [script, required] of steps) {
  const result = spawnSync(process.execPath, [`${root}scripts/${script}`], {
    stdio: "inherit",
    cwd: root,
  });
  if (result.status !== 0) {
    if (required) failed = true;
    console.warn(`[refresh] ${script} failed (${result.status}); keeping the previous file`);
  }
}

/**
 * Recomputes the championship tables from the classification when the standings
 * endpoint lags. Points only come from races and sprints, so the sheets are
 * enough; constructor points are attributed per race row, because a driver who
 * switched teams mid-season must not carry a whole season to his new team.
 */
function fillStandings() {
  const data = readJson(`${root}public/data.json`);
  const details = readJson(detailsPath);
  if (!data || !details) return;

  // The horizon comes from the sheets: a sheet only exists once its session
  // has finished, and it is fresher than a standings endpoint that can lag a
  // whole round. Every round up to it needs a race sheet, or the totals would
  // silently lose points.
  const sheetRounds = Object.keys(details.races || {})
    .map(Number)
    .filter((round) => Number.isFinite(round) && details.races[round]?.length);
  if (!sheetRounds.length) return;
  const horizon = Math.max(...sheetRounds);
  const missing = (data.races || []).filter(
    (race) => race.round <= horizon && !details.races?.[race.round]?.length,
  );
  if (missing.length) return;

  const rowsIn = (sheet) =>
    Object.entries(sheet || {})
      .filter(([round]) => Number(round) <= horizon)
      .flatMap(([, rows]) => rows || []);

  const races = rowsIn(details.races);
  const sprints = rowsIn(details.sprints);
  const all = [...races, ...sprints];

  const points = new Map();
  const wins = new Map();
  const teamPoints = new Map();
  const teamWins = new Map();
  for (const row of all) {
    if (row.code) {
      points.set(row.code, (points.get(row.code) || 0) + (Number(row.points) || 0));
      if (row.pos === 1) wins.set(row.code, (wins.get(row.code) || 0) + 1);
    }
    if (row.teamId) {
      teamPoints.set(row.teamId, (teamPoints.get(row.teamId) || 0) + (Number(row.points) || 0));
      if (row.pos === 1) teamWins.set(row.teamId, (teamWins.get(row.teamId) || 0) + 1);
    }
  }

  let changed = false;
  const drivers = (data.drivers || [])
    .map((driver) => ({
      driver,
      points: points.get(driver.code) ?? driver.points,
      wins: wins.get(driver.code) ?? driver.wins,
    }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins || a.driver.pos - b.driver.pos);

  drivers.forEach((entry, index) => {
    if (entry.driver.points !== entry.points || entry.driver.pos !== index + 1) changed = true;
    entry.driver.points = entry.points;
    entry.driver.pos = index + 1;
    entry.driver.wins = entry.wins;
  });
  data.drivers = drivers.map((entry) => entry.driver);

  const teams = (data.teams || [])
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
  data.teams = teams.map((entry) => entry.team);

  if (changed) {
    writeFileSync(`${root}public/data.json`, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    console.log("[refresh] recomputed the championship tables from the classification");
  }
}

if (failed) {
  console.error("[refresh] a required step failed, not publishing the root copies");
  process.exitCode = 1;
} else {
  keepPublishedSheets(previousDetails);
  fillWinners();
  fillStandings();
  copyFileSync(`${root}public/data.json`, `${root}data.json`);
  copyFileSync(`${root}public/details.json`, `${root}details.json`);
  console.log("[refresh] published public/*.json to the repository root");
}
