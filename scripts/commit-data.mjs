/**
 * Commits the refreshed data and pushes it, or keeps the schedule alive.
 *
 *   node scripts/commit-data.mjs
 *
 * Used by the GitHub workflow and by scripts/refresh-and-push.mjs. Exits 0 even
 * when the push could not land: a lost race with another run is not an error,
 * the next tick picks the data up again. Written in Node so the same logic runs
 * on Linux CI and on a Windows machine or server.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const FILES = ["data.json", "details.json", "public/data.json", "public/details.json"];

function git(args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8" });
}

function gitOk(args) {
  const result = git(args);
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout || "").trim();
    if (message) console.warn("[commit] git " + args[0] + ": " + message.split("\n")[0]);
  }
  return result.status === 0;
}

function hasIdentity() {
  const name = spawnSync("git", ["config", "user.name"], { cwd: root, encoding: "utf8" });
  return name.status === 0 && name.stdout.trim().length > 0;
}

if (!hasIdentity()) {
  gitOk(["config", "user.name", "F1 data refresh"]);
  gitOk(["config", "user.email", "actions@users.noreply.github.com"]);
}

const changed = spawnSync(process.execPath, [`${root}scripts/data-changed.mjs`], {
  cwd: root,
  stdio: "inherit",
});

if (changed.status === 0) {
  gitOk(["add", ...FILES]);
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  if (!gitOk(["commit", "-q", "-m", `Refresh F1 data (${stamp})`])) process.exit(0);
} else {
  // Only the download time moved: leave the working tree clean.
  gitOk(["checkout", "--", ...FILES]);
  // GitHub pauses a schedule after 60 quiet days and the winter break is
  // longer, so one tiny commit every 45 days keeps it running.
  const keepalive = spawnSync(process.execPath, [`${root}scripts/keepalive.mjs`], {
    cwd: root,
    stdio: "inherit",
  });
  if (keepalive.status !== 0) {
    console.log("[commit] nothing to commit");
    process.exit(0);
  }
  gitOk(["add", ".github/keepalive"]);
  if (!gitOk(["commit", "-q", "-m", "Keep the refresh schedule active"])) process.exit(0);
}

// Another run may have pushed meanwhile. Rebase and retry; `-X theirs` keeps
// this run's freshly downloaded data when both sides touched the same file.
for (let attempt = 1; attempt <= 3; attempt += 1) {
  gitOk(["fetch", "--quiet", "origin", "main"]);
  if (gitOk(["rebase", "--autostash", "-X", "theirs", "origin/main"])) {
    if (gitOk(["push", "--quiet", "origin", "HEAD:main"])) {
      console.log(`[commit] pushed on attempt ${attempt}`);
      process.exit(0);
    }
  } else {
    gitOk(["rebase", "--abort"]);
  }
  console.warn(`[commit] attempt ${attempt} did not land; retrying`);
  if (attempt < 3) {
    // Busy-wait without async so the script stays a simple one-shot.
    spawnSync(process.execPath, ["-e", `setTimeout(()=>{}, ${attempt * 3000})`]);
  }
}

console.warn("[commit] could not push this time; the next tick will retry");
process.exit(0);
