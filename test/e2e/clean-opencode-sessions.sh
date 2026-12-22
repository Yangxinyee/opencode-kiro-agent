#!/bin/zsh
# Deletes all OpenCode sessions in the test folders, and no others, so they do not pile up in the app's sidebar.
set -u
here="${0:A:h}"
root="${here:h}"
cd "$here"
for id in $(opencode session list --standalone -n 1000 --format json 2>/dev/null | python3 -I -c '
import json, sys
dirs = {sys.argv[1] + "/e2e", sys.argv[1] + "/e2e/api-work", sys.argv[1] + "/e2e-deny", sys.argv[1] + "/e2e-trust"}
try:
    listing = json.load(sys.stdin)
except Exception:
    listing = []
print("\n".join(s["id"] for s in listing if s.get("directory") in dirs))' "$root"); do
  opencode session delete --standalone "$id" > /dev/null 2>&1
done
