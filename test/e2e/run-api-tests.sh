#!/bin/zsh
# API-level scenarios (cancel, permissions, image/PDF results, steering, parallel sessions) against a private
# `opencode serve` on 127.0.0.1:4917, so the OpenCode service you use day to day is not touched.
# Usage: ./run-api-tests.sh   (signed in with kiro-cli login, or with KIRO_API_KEY set)
set -u
cd "${0:A:h}"
opencode serve --hostname 127.0.0.1 --port 4917 > serve.log 2>&1 &
SERVER=$!
export OC_SERVER_PID=$SERVER
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null; rm -f serve.log; ./clean-opencode-sessions.sh; ./clean-kiro-sessions.sh' EXIT
for i in {1..30}; do grep -q "server password" serve.log 2>/dev/null && break; sleep 0.5; done
python3 -I api_tests.py
