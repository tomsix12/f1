/**
 * Writes a tiny heartbeat when the repository has been quiet for weeks.
 *
 *   node scripts/keepalive.mjs [--days 45]
 *
 * GitHub pauses scheduled workflows in a repository that sees no commits for
 * 60 days. The refresh job commits whenever a result changes, so a season keeps
 * it alive on its own, but the winter break can be longer than that. Writing
 * one file every month and a half keeps the schedule running without adding
 * noise to the data.
 *
 * Exit code 0 means the heartbeat was written (so the workflow commits it),
 * 1 means nothing to do.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const daysArg = process.argv.indexOf("--days");
const days = daysArg > -1 ? Number(process.argv[daysArg + 1]) : 45;
const limit = (Number.isFinite(days) ? days : 45) * 24 * 60 * 60 * 1000;

function lastCommitMs() {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%ct", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    });
    const seconds = Number(out.trim());
    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  } catch {
    return 0;
  }
}

const age = Date.now() - lastCommitMs();
if (age < limit) {
  console.log(`[keepalive] last commit was ${Math.round(age / 86_400_000)} days ago; nothing to do`);
  process.exit(1);
}

mkdirSync(`${root}.github`, { recursive: true });
writeFileSync(`${root}.github/keepalive`, `${new Date().toISOString()}\n`, "utf8");
console.log(`[keepalive] repository quiet for ${Math.round(age / 86_400_000)} days; wrote the heartbeat`);
process.exit(0);
