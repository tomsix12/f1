/**
 * Refreshes the data files and pushes them, from a machine rather than CI.
 *
 *   node scripts/refresh-and-push.mjs
 *
 * For a server: run it from cron every ten minutes. The commit/push logic is
 * shared with the GitHub workflow (scripts/commit-data.mjs), so both paths are
 * safe next to each other.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const refresh = spawnSync(process.execPath, [`${root}scripts/refresh.mjs`], {
  cwd: root,
  stdio: "inherit",
});
if (refresh.status !== 0) {
  console.error("[refresh-and-push] the data refresh failed; leaving the files alone");
  process.exit(1);
}

const commit = spawnSync(process.execPath, [`${root}scripts/commit-data.mjs`], {
  cwd: root,
  stdio: "inherit",
});
if (commit.status !== 0) {
  console.error("[refresh-and-push] committing failed");
  process.exitCode = 1;
}
