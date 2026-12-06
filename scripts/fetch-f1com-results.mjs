/**
 * Fallback source for a race classification: the official Formula 1 site.
 *
 *   node scripts/fetch-f1com-results.mjs
 *
 * Jolpica (Ergast) sometimes takes hours to publish a finished Grand Prix,
 * which leaves the site showing the previous round. The official results page
 * carries the same classification within minutes, so the refresh job fills any
 * missing round from there. Jolpica always wins when it has the data.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const detailsPath = `${root}public/details.json`;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BASE = "https://www.formula1.com";

/** Official team name (as printed) -> constructor id used across the site. */
const TEAM_IDS = [
  ["mclaren", "mclaren"],
  ["ferrari", "ferrari"],
  ["red bull", "red_bull"],
  ["mercedes", "mercedes"],
  ["aston martin", "aston_martin"],
  ["alpine", "alpine"],
  ["williams", "williams"],
  ["racing bulls", "racing_bulls"],
  ["rb f1 team", "racing_bulls"],
  ["haas", "haas"],
  ["sauber", "sauber"],
  ["audi", "audi"],
  ["cadillac", "cadillac"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, attempt = 0) {
  let response;
  try {
    response = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" } });
  } catch (error) {
    if (attempt >= 3) throw error;
    await sleep(1500 * (attempt + 1));
    return get(url, attempt + 1);
  }
  if (!response.ok) {
    if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
      await sleep(2000 * (attempt + 1));
      return get(url, attempt + 1);
    }
    throw new Error(url + " " + response.status);
  }
  return response.text();
}

function stripTags(value) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function teamIdFor(name) {
  const lower = name.toLowerCase();
  for (const [needle, id] of TEAM_IDS) if (lower.includes(needle)) return id;
  return "";
}

/** Race ids in calendar order, with the country label the site prints. */
async function raceIndex() {
  const html = await get(`${BASE}/en/results/2026/races`);
  const seen = new Map();
  const re =
    /\/en\/results\/2026\/races\/(\d+)\/([a-z0-9-]+)\/race-result"[\s\S]{0,2500}?<span class="mr-px-32">([^<]+)<\/span>/g;
  let match;
  while ((match = re.exec(html))) {
    const id = Number(match[1]);
    if (!seen.has(id)) seen.set(id, { id, slug: match[2], country: stripTags(match[3]) });
  }
  return [...seen.values()].sort((a, b) => a.id - b.id);
}

const slugify = (value) =>
  String(value)
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Country spellings that differ between the calendar and the F1 site. */
const COUNTRY_ALIASES = {
  uae: ["abu dhabi", "united arab emirates"],
  uk: ["great britain", "british"],
  usa: ["united states", "miami", "las vegas", "austin"],
  "south korea": ["korea"],
  netherlands: ["dutch"],
  spain: ["spanish", "madrid", "barcelona"],
  italy: ["italian", "monza"],
  japan: ["japanese", "suzuka"],
  brazil: ["brazilian", "sao paulo"],
  mexico: ["mexican"],
  canada: ["canadian", "montreal"],
  australia: ["australian", "melbourne"],
  china: ["chinese", "shanghai"],
  singapore: ["singapore", "marina bay"],
  qatar: ["qatar", "lusail"],
  azerbaijan: ["azerbaijan", "baku"],
  austria: ["austrian", "spielberg"],
  hungary: ["hungarian", "hungaroring"],
  belgium: ["belgian", "spa"],
  monaco: ["monaco", "monte carlo"],
  malaysia: ["malaysia", "sepang", "kuala lumpur"],
};

/**
 * Finds the results page for one calendar round. Matching is by name, country
 * and circuit rather than by position: the F1 site lists its own set of rounds
 * (a cancelled race is missing, a replacement is added), so counting links
 * would silently pick the wrong Grand Prix.
 */
function findRacePage(races, race) {
  const name = slugify(String(race.name).replace(/grand prix/i, ""));
  const country = String(race.country || "").toLowerCase();
  const extra = [
    ...(COUNTRY_ALIASES[country] || []),
    slugify(race.circuit || ""),
    slugify(race.city || ""),
  ].filter(Boolean);

  let best = null;
  let bestScore = 0;
  for (const entry of races) {
    let score = 0;
    if (entry.slug === name) score += 10;
    else if (name && (entry.slug.includes(name) || name.includes(entry.slug))) score += 6;
    const label = entry.country.toLowerCase();
    if (label && (label === country || country.includes(label))) score += 5;
    for (const alias of extra) {
      if (alias && (entry.slug.includes(alias) || label.includes(alias))) score += 4;
    }
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return bestScore >= 4 ? best : null;
}

/** Parses one classification table into result rows. */
function parseResults(html) {
  const bodyStart = html.indexOf("<tbody");
  if (bodyStart < 0) return [];
  const bodyEnd = html.indexOf("</tbody>", bodyStart);
  const body = html.slice(bodyStart, bodyEnd < 0 ? undefined : bodyEnd);

  const rows = [];
  const retired = [];
  const rowRe = /<tr[\s\S]*?<\/tr>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(body))) {
    const cells = [...rowMatch[0].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
    if (cells.length < 6) continue;

    const posText = stripTags(cells[0]);
    const pos = Number(posText);
    // "NC" marks a car that was not classified; it still gets a position at
    // the end of the sheet, like the official classification does.
    const classified = Number.isFinite(pos) && pos > 0;

    const driverCell = cells[2];
    // The visible name is split into given/family; the mobile-only span holds
    // the three-letter code.
    const codeMatch = driverCell.match(/<span class="md:hidden">([A-Z]{2,3})<\/span>/);
    const givenMatch = driverCell.match(/<span class="max-lg:hidden">([^<]*)<\/span>/);
    const familyMatch = driverCell.match(/<span class="max-md:hidden">([^<]*)<\/span>/);
    const code = codeMatch ? codeMatch[1].toUpperCase() : "";
    const given = givenMatch ? stripTags(givenMatch[1]) : "";
    const family = familyMatch ? stripTags(familyMatch[1]) : "";

    const team = stripTags(cells[3]);
    const laps = Number(stripTags(cells[4])) || 0;
    const time = stripTags(cells[5]);
    const points = Number(stripTags(cells[6])) || 0;
    const finished = /^\d+:\d+/.test(time) || /^\+\d/.test(time);

    const row = {
      pos: classified ? pos : 0,
      code,
      driver: `${given} ${family}`.trim(),
      teamId: teamIdFor(team),
      team,
      grid: 0,
      laps,
      status: finished ? "Finished" : time || "DNF",
      time: finished ? time : time || "—",
      points,
      fastestLap: false,
      fastestLapTime: "",
      fastestLapLap: 0,
    };

    if (classified) rows.push(row);
    else retired.push(row);
  }

  // Retired cars are appended in the order the page lists them.
  const last = rows.reduce((max, row) => Math.max(max, row.pos), 0);
  retired.forEach((row, index) => rows.push({ ...row, pos: last + index + 1 }));
  return rows.sort((a, b) => a.pos - b.pos);
}

async function main() {
  const bundle = JSON.parse(readFileSync(detailsPath, "utf8"));
  // The driver directory gives the full names and constructor ids the rest of
  // the site already uses, so a scraped sheet matches everything else.
  let drivers = [];
  let calendar = [];
  try {
    const data = JSON.parse(readFileSync(`${root}public/data.json`, "utf8"));
    drivers = data.drivers || [];
    calendar = data.races || [];
  } catch {
    /* the names from the page are used as they are */
  }
  const byCode = new Map(drivers.filter((d) => d.code).map((d) => [d.code, d]));

  const index = await raceIndex();
  const missing = calendar
    .filter((race) => !bundle.races[race.round]?.length)
    .sort((a, b) => a.round - b.round);

  if (!missing.length) {
    console.log("[f1com] every published round already has a classification");
    return;
  }

  let changed = false;
  for (const race of missing) {
    const page = findRacePage(index, race);
    if (!page) {
      console.log(`[f1com] round ${race.round} (${race.name}): no matching page on the F1 site`);
      continue;
    }
    const url = `${BASE}/en/results/2026/races/${page.id}/${page.slug}/race-result`;
    try {
      const html = await get(url);
      const rows = parseResults(html).map((row) => {
        const known = byCode.get(row.code);
        return known
          ? { ...row, driver: known.name, teamId: known.teamId || row.teamId, team: known.team || row.team }
          : row;
      });
      if (rows.length < 2) {
        console.log(`[f1com] round ${race.round}: no classification on the page yet`);
        continue;
      }
      // Grid and the fastest lap are not on this page; keep what we have.
      bundle.races[race.round] = rows;
      changed = true;
      console.log(
        `[f1com] round ${race.round} (${race.name}): ${rows.length} rows, winner ${rows[0].code} (${rows[0].driver})`,
      );
    } catch (error) {
      console.warn(`[f1com] round ${race.round} failed:`, error.message);
    }
    await sleep(800);
  }

  if (!changed) return;
  bundle.fetchedAt = new Date().toISOString();
  writeFileSync(detailsPath, JSON.stringify(bundle), "utf8");
  console.log("[f1com] wrote the missing classifications into public/details.json");
}

main().catch((error) => {
  console.error("[f1com] failed:", error);
  process.exitCode = 1;
});
