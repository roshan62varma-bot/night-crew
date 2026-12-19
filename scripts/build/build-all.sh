#!/usr/bin/env bash
# Autonomous build driver: Tirion implements each brief in docs/tirion-briefs/; lint + typecheck + tests gate
# every commit; GitHub Copilot rate limits (429 + retry-after) are waited out automatically.
# Run from anywhere:  nohup scripts/build/build-all.sh > .tirion-runs/build-all.log 2>&1 &
set -u
cd "$(dirname "$0")/../.."
status() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a BUILD_STATUS.md; }

# If the newest Tirion run hit a 429, sleep until its retry-after has passed (+2 min). Returns 0 if it waited.
rate_wait() {
  local err t h m s secs
  # only errors written by THIS attempt count (newer than the marker), never stale ones
  err=$(find .tirion-runs -maxdepth 1 -name '*.err' -newer .tirion-runs/.attempt-marker 2>/dev/null | xargs -r ls -t 2>/dev/null | head -1)
  [ -n "$err" ] || return 1
  grep -E "^error:" "$err" | grep -qiE "429 Too Many Requests|rate limit|usage limit|limit reached" || return 1
  t=$(grep -oE "retry after [0-9hms ]+" "$err" | head -1)
  h=$(echo "$t" | grep -oE "[0-9]+h" | tr -d h); m=$(echo "$t" | grep -oE "[0-9]+m" | tr -d m); s=$(echo "$t" | grep -oE "[0-9]+s" | tr -d s)
  secs=$(( ${h:-0}*3600 + ${m:-0}*60 + ${s:-0} + 120 ))
  [ "$secs" -gt 120 ] || secs=1800
  status "Copilot rate limit hit; sleeping ${secs}s"
  mv "$err" "$err.ratelimited"
  sleep "$secs"
  return 0
}

for brief in docs/tirion-briefs/0[1-9]-*.md docs/tirion-briefs/09z-*.md; do
  name=$(basename "$brief" .md)
  grep -q "^DONE $name" BUILD_STATUS.md 2>/dev/null && continue
  status "START $name"
  attempt=0
  while :; do
    attempt=$((attempt+1))
    touch .tirion-runs/.attempt-marker; sleep 1
    skip=0; [ "$name" = "01-scaffold-config-log" ] && [ "$attempt" = 1 ] && skip=1
    if SKIP_FIRST=$skip scripts/build/tirion-loop.sh "$brief" 6; then
      echo "DONE $name" >> BUILD_STATUS.md   # recorded inside the commit so a revert can never lose it
      git add -A
      git commit -q -m "feat: ${name#??-} (built by Tirion from $brief)" -m "Co-Authored-By: Tirion <noreply@tirioncode.com>"
      git push -q origin HEAD:main || status "push failed for $name (will retry with next commit)"
      status "GREEN + committed $name"
      break
    fi
    if rate_wait; then attempt=$((attempt-1)); continue; fi
    if [ "$attempt" -ge 3 ]; then status "STUCK $name after $attempt attempts - needs review"; exit 1; fi
    status "retry $name (attempt $attempt)"
  done
done
status "ALL BRIEFS GREEN"
