import { readFileSync } from "node:fs";

const data = JSON.parse(readFileSync("public/data.json", "utf8"));
const details = JSON.parse(readFileSync("public/details.json", "utf8"));
const circuits = readFileSync("src/data/circuits.ts", "utf8");

const missingShapes = data.races
  .filter((race) => !circuits.includes(`"${race.round}": {`))
  .map((race) => race.round);
console.log("rounds:", data.races.length, "| circuit shapes missing:", missingShapes.length ? missingShapes.join(", ") : "none");

const codes = new Set(data.drivers.map((driver) => driver.code));
const unknown = new Set();
for (const rows of Object.values(details.races)) {
  for (const row of rows) if (!codes.has(row.code)) unknown.add(row.code);
}
console.log("driver codes in sheets but not in standings:", unknown.size ? [...unknown].join(", ") : "none");

// Every round with a qualifying sheet must have a pole, and every pole code
// must be a real driver.
const poleRounds = Object.keys(details.qualifying).map(Number).filter(Number.isFinite);
const missingPoles = poleRounds.filter((round) => !details.poles[round]);
const badPoles = Object.entries(details.poles).filter(([, code]) => !codes.has(code));
console.log("qualifying rounds:", poleRounds.length, "| missing poles:", missingPoles.length ? missingPoles.join(", ") : "none");
console.log("poles pointing at unknown drivers:", badPoles.length ? JSON.stringify(badPoles) : "none");

// Grid data availability per round (explains the provisional note).
const noGrid = Object.entries(details.races)
  .filter(([, rows]) => !rows.some((row) => row.grid > 0))
  .map(([round]) => Number(round));
console.log("rounds without grid data:", noGrid.length ? noGrid.map((r) => "R" + r).join(", ") : "none");
