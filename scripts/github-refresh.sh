#!/usr/bin/env bash
# Refreshes the data on a ten-minute cycle for the whole job.
#
#   bash scripts/github-refresh.sh [iterations]
#
# GitHub's scheduler is best effort: a `*/10` cron on a public repository can be
# delayed for hours, which would leave the committed fallback files stale. So
# one scheduled run stays alive and refreshes six times, ten minutes apart, and
# commits whenever a result actually changed. The workflow starts a new one
# every hour.
set -uo pipefail

iterations="${1:-6}"
export PATH="$PATH:/usr/local/bin"

for i in $(seq 1 "$iterations"); do
  echo "=== refresh $i/$iterations at $(date -u +%H:%M:%SZ) ==="
  if node scripts/refresh.mjs; then
    node scripts/commit-data.mjs
  else
    echo "refresh failed; the previous files are kept"
  fi
  if [ "$i" -lt "$iterations" ]; then
    sleep 600
  fi
done

echo "=== loop finished at $(date -u +%H:%M:%SZ) ==="
