#!/usr/bin/env bash
# Runs one build brief through Tirion headless and keeps the result JSON for the record.
set -u
brief="$1"; name=$(basename "$brief" .md)
mkdir -p .tirion-runs
TIRION_BUILD_PROVIDER_PROFILE="${TIRION_BUILD_PROVIDER:-claude_code}" /c/Users/Dell/AppData/Local/Programs/tirion/tirion.exe --prompt "@$brief" --format result-json --build-base-model "${TIRION_BUILD_MODEL:-claude-sonnet-5-5}" \
  --access workspace --prompt-permission-mode allow-and-record \
  --allow-network --timeout "${2:-2400}" \
  > ".tirion-runs/$name.json" 2> ".tirion-runs/$name.err"
code=$?
node -e "const r=require('./.tirion-runs/$name.json');console.log('exit=$code', r.outcome?.status, 'tools', JSON.stringify(r.tools), 'model', r.effective_model);console.log((r.final_text||'').slice(-1500))" 2>/dev/null || tail -20 ".tirion-runs/$name.err"
