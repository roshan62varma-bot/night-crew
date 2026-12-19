#!/usr/bin/env bash
# Build loop: Tirion implements a brief; we run the checks; failures go back to Tirion until green.
# A brief only counts as done when (1) Tirion's own run of the brief completed, (2) every file the
# brief names exists, and (3) lint + typecheck + tests pass. Exit 3 = rate limited (driver waits).
set -u
brief="$1"; max="${2:-6}"; name=$(basename "$brief" .md); here="$(dirname "$0")"
# only the final error line counts: briefs and code may legitimately mention rate limits
rate_limited() { grep -E "^error:" "$1" 2>/dev/null | grep -qiE "429 Too Many Requests|rate limit|usage limit|limit reached"; }

if [ "${SKIP_FIRST:-0}" != 1 ]; then
  ok=0
  for t in 1 2 3; do
    "$here/run-tirion.sh" "$brief" 2400
    st=$(node -e "try{console.log(require('./.tirion-runs/$name.json').outcome?.status||'none')}catch{console.log('none')}")
    [ "$st" = "completed" ] && { ok=1; break; }
    rate_limited ".tirion-runs/$name.err" && { echo "RATE LIMITED on brief run"; exit 3; }
    echo "--- brief run $t ended with '$st'; running the brief again"
    sleep 30
  done
  [ "$ok" = 1 ] || { echo "BRIEF RUN NEVER COMPLETED"; exit 1; }
fi

# files the brief names (examples that are not deliverables are excluded)
expected=$(grep -oE '`(src|tests|scripts)/[A-Za-z0-9_./-]+\.(ts|mjs|js)`' "$brief" | tr -d '`' | sort -u | grep -vxE 'src/x\.ts|src/math\.js|src/report/publish\.ts' || true)

for i in $(seq 1 "$max"); do
  missing=""; for f in $expected; do [ -f "$f" ] || missing="$missing $f"; done
  out=$( { npm run -s lint 2>&1 && npm run -s typecheck 2>&1 && npm test 2>&1; } ; echo "__rc=$?" )
  rc=$(printf '%s' "$out" | tail -1 | sed 's/__rc=//')
  if [ "$rc" = "0" ] && [ -z "$missing" ]; then echo "CHECKS GREEN after $((i-1)) fix rounds"; printf '%s\n' "$out" | grep -E "Tests |Test Files|All files|^ *src" | head -30; exit 0; fi
  fix=".tirion-runs/$name-fix$i.md"
  { echo "# Fix round $i for $brief"; echo
    echo "Read AGENTS.md and $brief. The brief is not finished yet. Implement everything it asks for (never weaken configs or delete tests) so that lint, typecheck and tests pass; re-run them yourself with npm.cmd and keep going until green. Do not ask questions."; echo
    [ -n "$missing" ] && { echo "These files the brief requires do not exist yet:$missing"; echo; }
    echo "Check output (tail):"; echo '```'; printf '%s\n' "$out" | grep -vE "^\s*$" | tail -120; echo '```'; } > "$fix"
  echo "--- round $i: not done (missing:${missing:- none}, rc=$rc), sending to Tirion"; "$here/run-tirion.sh" "$fix" 1800
  rate_limited ".tirion-runs/$name-fix$i.err" && { echo "RATE LIMITED in round $i"; exit 3; }
done
echo "STILL RED after $max rounds"; exit 1
