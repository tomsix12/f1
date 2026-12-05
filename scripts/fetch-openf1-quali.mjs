/**
 * Adds the newest qualifying classification from OpenF1 when Jolpica has not
 * published it yet.
 *
 *   node scripts/fetch-openf1-quali.mjs
 *
 * Jolpica can take hours to publish a qualifying sheet, which leaves the site
 * showing the previous round after the session has ended. OpenF1 publishes the
 * official positions and the Q1/Q2/Q3 lap times within minutes, so the sheet
 * is rebuilt from it. Jolpica stays the source of truth: an existing sheet
 * with lap times is never replaced, and a sheet with blank times is filled.
 *
 * Keeps src/data/details.ts (ResultsBundle) in sync when the model changes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dataPath = `${root}public/data.json`;
const detailsPath = `${root}public/details.json`;

const HEADERS = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 F1Calendar/2.0",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(url, attempt = 0) {
  const response = await fetch(url, { headers: HEADERS });
  if (response.status === 429 || response.status >= 500) {
    if (attempt >= 4) throw new Error(url + " " + response.status);
    await sleep(1500 * (attempt + 1));
    return get(url, attempt + 1);
  }
  if (!response.ok) throw new Error(url + " " + response.status);
  return response.json();
}

/** [84.544, 84.11, 83.956] (or "84.544 84.11 83.956") → ["1:24.544", "1:24.110", "1:23.956"] */
function segments(raw) {
  const values = Array.isArray(raw)
    ? raw
    : String(raw || "").trim().split(/\s+/).filter(Boolean);
  return values
    .map((value) => {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) return "";
      const minutes = Math.floor(seconds / 60);
      const rest = (seconds - minutes * 60).toFixed(3).padStart(6, "0");
      return minutes ? `${minutes}:${rest}` : rest;
    });
}

function roundForSession(data, session) {
  const start = Date.parse(session.date_start);
  if (!Number.isFinite(start)) return 0;
  let best = 0;
  let bestGap = Infinity;
  for (const race of data.races) {
    const slot = (race.sessions || []).find((item) => item.type === "qualifying");
    const when = Date.parse(slot?.start || "");
    if (!Number.isFinite(when)) continue;
    const gap = Math.abs(when - start);
    if (gap < bestGap) {
      bestGap = gap;
      best = race.round;
    }
  }
  // Sessions are listed in UTC; allow a generous margin for clock drift.
  return bestGap <= 6 * 60 * 60 * 1000 ? best : 0;
}

async function main() {
  const data = JSON.parse(readFileSync(dataPath, "utf8"));
  const bundle = JSON.parse(readFileSync(detailsPath, "utf8"));
  const year = Number(data.season) || new Date().getUTCFullYear();
  const now = Date.now();

  const sessions = await get(`https://api.openf1.org/v1/sessions?year=${year}&session_name=Qualifying`);
  const past = (Array.isArray(sessions) ? sessions : [])
    .filter((session) => Date.parse(session.date_start) <= now)
    .sort((a, b) => Date.parse(a.date_start) - Date.parse(b.date_start));
  const latest = past[past.length - 1];
  if (!latest) {
    console.log("[openf1-quali] no completed qualifying session yet");
    return;
  }

  const round = roundForSession(data, latest);
  if (!round) {
    console.log("[openf1-quali] could not match the session to a round");
    return;
  }

  const existing = bundle.qualifying[round];
  if (existing?.length && existing.some((row) => row.q1 || row.q2 || row.q3)) {
    console.log(`[openf1-quali] round ${round} already has lap times`);
    return;
  }

  const [results, drivers] = await Promise.all([
    get(`https://api.openf1.org/v1/session_result?session_key=${latest.session_key}`),
    get(`https://api.openf1.org/v1/drivers?session_key=${latest.session_key}`),
  ]);

  const codeByNumber = new Map();
  for (const driver of drivers || []) {
    const code = String(driver.name_acronym || "").toUpperCase();
    if (driver.driver_number != null && code) codeByNumber.set(Number(driver.driver_number), code);
  }

  const standings = new Map((data.drivers || []).map((driver) => [driver.code, driver]));

  const rows = (Array.isArray(results) ? results : [])
    .filter((row) => Number(row.position) > 0)
    .sort((a, b) => Number(a.position) - Number(b.position))
    .map((row) => {
      const code = codeByNumber.get(Number(row.driver_number)) || "";
      const standing = standings.get(code);
      const [q1 = "", q2 = "", q3 = ""] = segments(row.duration);
      return {
        pos: Number(row.position) || 0,
        code,
        driver: standing?.name || code,
        teamId: standing?.teamId || "",
        team: standing?.team || "",
        q1,
        q2,
        q3,
      };
    })
    .filter((row) => row.code);

  if (rows.length < 2) {
    console.log("[openf1-quali] OpenF1 returned no usable classification");
    return;
  }

  bundle.qualifying[round] = rows;
  const pole = rows.find((row) => row.pos === 1);
  if (pole?.code) bundle.poles[round] = pole.code;
  bundle.fetchedAt = new Date().toISOString();

  writeFileSync(detailsPath, JSON.stringify(bundle), "utf8");
  console.log(
    `[openf1-quali] wrote round ${round} qualifying from OpenF1 — ` +
      `${rows.length} rows, pole ${pole?.code || "?"} (session ${latest.session_key})`,
  );
}

main().catch((error) => {
  console.error("[openf1-quali] failed:", error);
  process.exitCode = 1;
});
