#!/bin/zsh
# Deletes all Kiro sessions in the test folders, and no others. Uses your kiro-cli login, or KIRO_API_KEY if set.
set -u
here="${0:A:h}"
for dir in "$here" "$here/api-work" "$here/../e2e-deny" "$here/../e2e-trust"; do
  [[ -d "$dir" ]] || continue
  cd "$dir" || continue
  for id in $(kiro-cli chat --list-sessions --format json 2>/dev/null | python3 -I -c '
import json, os, sys
try:
    listing = json.load(sys.stdin)
except Exception:
    listing = []
print("\n".join(s["sessionId"] for entry in listing if entry.get("cwd") == os.getcwd() for s in entry["sessions"]))'); do
    kiro-cli chat --delete-session "$id" > /dev/null 2>&1
  done
done
