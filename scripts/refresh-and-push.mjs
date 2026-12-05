/**
 * Refreshes the data files and pushes them, from a machine rather than CI.
 *
 *   node scripts/refresh-and-push.mjs
 *
 * GitHub's scheduled workflow is the primary path, but its cron can sit idle
 * for an hour or more. This script is the fallback: a local scheduled task runs
 * it, and the result is identical — fresh files committed to main, which
 * redeploys the site. Pushes nothing when only the download time moved.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const FILES = ["data.json", "details.json", "public/data.json", "public/details.json"];

function git(args, allowFail = false) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    if (allowFail) return "";
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || "").trim());
  }
  return (result.stdout || "").trim();
}

const refresh = spawnSync(process.execPath, [`${root}scripts/refresh.mjs`], {
  cwd: root,
  stdio: "inherit",
});
if (refresh.status !== 0) {
  console.error("[refresh-and-push] the data refresh failed; leaving the files alone");
  process.exit(1);
}

// Exit code 0 means real content changed, not just `fetchedAt`.
const changed = spawnSync(process.execPath, [`${root}scripts/data-changed.mjs`], {
  cwd: root,
  stdio: "inherit",
});
if (changed.status !== 0) {
  git(["checkout", "--", ...FILES], true);
  console.log("[refresh-and-push] nothing new, staying quiet");
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
git(["add", ...FILES]);
git(["commit", "-q", "-m", `Refresh F1 data (${stamp})`]);

// The push can race with a commit from CI or another machine.
git(["pull", "--rebase", "--no-edit", "origin", "main"], true);
try {
  git(["push", "origin", "main"]);
  console.log("[refresh-and-push] pushed fresh data");
} catch (error) {
  console.error("[refresh-and-push] push failed:", error.message);
  process.exitCode = 1;
}
