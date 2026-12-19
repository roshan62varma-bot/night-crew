#!/usr/bin/env bash
# Build loop: Tirion implements a brief; we run the checks; failures go back to Tirion until green.
set -u
brief="$1"; max="${2:-6}"; name=$(basename "$brief" .md)
[ "${SKIP_FIRST:-0}" = 1 ] || "$(dirname "$0")/run-tirion.sh" "$brief" 2400
for i in $(seq 1 "$max"); do
  out=$( { npm run -s lint 2>&1 && npm run -s typecheck 2>&1 && npm test 2>&1; } ; echo "__rc=$?" )
  rc=$(printf '%s' "$out" | tail -1 | sed 's/__rc=//')
  if [ "$rc" = "0" ]; then echo "CHECKS GREEN after $((i-1)) fix rounds"; printf '%s\n' "$out" | grep -E "Tests |Test Files|All files|^ *src" | head -30; exit 0; fi
  fix=".tirion-runs/$name-fix$i.md"
  { echo "# Fix round $i for $brief"; echo; echo "Read AGENTS.md. The checks fail. Fix the code (never weaken configs or delete tests) so that lint, typecheck and tests pass, re-run them yourself with npm.cmd, and keep going until green. Do not ask questions."; echo; echo "Failing output (tail):"; echo '```'; printf '%s\n' "$out" | grep -vE "^\s*$" | tail -120; echo '```'; } > "$fix"
  echo "--- round $i: checks failed, sending to Tirion"; "$(dirname "$0")/run-tirion.sh" "$fix" 1800
  # a rate-limited round cannot make progress: stop now so the driver waits out the limit
  grep -q "429 Too Many Requests" ".tirion-runs/$name-fix$i.err" 2>/dev/null && { echo "RATE LIMITED in round $i"; exit 3; }
done
echo "STILL RED after $max rounds"; exit 1
