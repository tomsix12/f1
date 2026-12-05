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

const previousDetails = readJson(detailsPath);

const steps = [
  ["fetch-data.mjs", true],
  ["fetch-details.mjs", true],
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

if (failed) {
  console.error("[refresh] a required step failed, not publishing the root copies");
  process.exitCode = 1;
} else {
  keepPublishedSheets(previousDetails);
  copyFileSync(`${root}public/data.json`, `${root}data.json`);
  copyFileSync(`${root}public/details.json`, `${root}details.json`);
  console.log("[refresh] published public/*.json to the repository root");
}
