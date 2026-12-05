/**
 * Exit code 0 when the freshly downloaded data differs from HEAD, 1 when only
 * the `fetchedAt` timestamp moved.
 *
 *   node scripts/data-changed.mjs
 *
 * The scheduled refresh runs every ten minutes, and every run rewrites
 * `fetchedAt`. Committing that alone would redeploy the site 144 times a day
 * for nothing, so the workflow only pushes when a real value changed.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = ["data.json", "details.json", "public/data.json", "public/details.json"];

/** Stable string of a JSON payload without the volatile timestamp. */
function stable(value) {
  const parsed = JSON.parse(value);
  delete parsed.fetchedAt;
  return JSON.stringify(parsed);
}

function fromHead(file) {
  try {
    return execFileSync("git", ["show", `HEAD:${file}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

let changed = false;
for (const file of files) {
  const next = readFileSync(`${root}${file}`, "utf8");
  const head = fromHead(file);
  if (!head) {
    changed = true;
    break;
  }
  try {
    if (stable(head) !== stable(next)) {
      changed = true;
      break;
    }
  } catch {
    changed = true;
    break;
  }
}

console.log(changed ? "[data-changed] new data" : "[data-changed] nothing new");
process.exit(changed ? 0 : 1);
