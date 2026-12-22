#!/bin/zsh
# End-to-end regression for the kiro-agent plugin. Runs a private OpenCode server per case (--standalone), so the
# OpenCode service you use day to day is not touched. Uses your kiro-cli login, or KIRO_API_KEY if set.
# Usage: ./run-e2e.sh [model]
set -u
cd "${0:A:h}"
MODEL="${1:-kiro-agent/claude-haiku-5.5}"
OUT="$(mktemp -d)"
pass=0; fail=0
# kiro-cli processes that were running before the tests; only new ones count as left over
BEFORE="$(pgrep -f 'kiro-cli acp' | sort)"
check() { if [[ "$2" == *"$3"* ]]; then echo "PASS $1"; ((pass++)); else echo "FAIL $1: got [$2]"; ((fail++)); fi }
text() { python3 -I -c 'import json,sys; print("".join(json.loads(l).get("part",{}).get("text","") for l in open(sys.argv[1]) if l.strip().startswith("{") and json.loads(l)["type"]=="text"))' "$1"; }
tools() { python3 -I -c 'import json,sys; print(",".join(json.loads(l)["part"].get("tool","")+":"+json.loads(l)["part"].get("state",{}).get("status","") for l in open(sys.argv[1]) if l.strip().startswith("{") and json.loads(l)["type"]=="tool_use"))' "$1"; }
run() { local name=$1; shift; timeout 300 opencode run --standalone --format json -m "$MODEL" "$@" > "$OUT/$name.json" 2> "$OUT/$name.err"; }

printf 'the magic word is MANGO-77\n' > notes.txt; printf 'alpha=11\n' > a.txt; printf 'beta=31\n' > b.txt; rm -f answer.txt

run E1 "Reply with exactly: PONG";                                        check E1-text "$(text $OUT/E1.json)" PONG
run E2 --auto "Read notes.txt, then create answer.txt containing only the magic word. Reply DONE."
check E2-tools "$(tools $OUT/E2.json)" "read:completed,write:completed"; check E2-file "$(cat answer.txt 2>/dev/null)" MANGO-77
run E3 --auto "Read a.txt and b.txt, then reply with alpha+beta as a number only."; check E3-text "$(text $OUT/E3.json)" 42
SID=$(python3 -I -c 'import json,sys; print(next(json.loads(l)["sessionID"] for l in open(sys.argv[1]) if l.strip().startswith("{")))' $OUT/E3.json)
run E4 -s "$SID" --auto "Multiply your previous answer by 2. Number only.";  check E4-text "$(text $OUT/E4.json)" 84
(cd ../e2e-deny && timeout 300 opencode run --standalone --format json -m "$MODEL" "Use the shell tool to run 'echo hello'. If the call is rejected, reply REJECTED and stop." > "$OUT/E5.json" 2> "$OUT/E5.err")
check E5-tools "$(tools $OUT/E5.json)" "shell:error"; check E5-text "$(text $OUT/E5.json)" REJECTED
# Kiro must confirm the requested level, in a new session and after a change in a resumed one. Title generation runs in
# its own process with its own level, so only answers to the requested level count.
export OPENCODE_KIRO_PATH="$PWD/kiro-log.py" KIRO_EFFORT_LOG="$OUT/effort.log"; effort() { awk -v want="$1" '$2 == want { last = $3 } END { print last }' "$KIRO_EFFORT_LOG" 2>/dev/null; }
MODEL="$MODEL#low" run E6 "Reply with exactly: LOW-OK"; check E6-text "$(text $OUT/E6.json)" LOW-OK; L="$(effort low)"; [[ "$L" == unsupported ]] && L="low (unsupported by this model)"; check E6-effort-low "$L" low
SID=$(python3 -I -c 'import json,sys; print(next(json.loads(l)["sessionID"] for l in open(sys.argv[1]) if l.strip().startswith("{")))' $OUT/E6.json)
MODEL="$MODEL#max" run E6b -s "$SID" "Reply with exactly: MAX-OK"; L="$(effort max)"; [[ "$L" == unsupported ]] && L="max (unsupported by this model)"; check E6-effort-max "$L" max
unset OPENCODE_KIRO_PATH KIRO_EFFORT_LOG
# A project whose own .kiro agent has the plugin's name and grants every built-in tool. OpenCode denies all tools here, so
# the file can only appear if Kiro used one of its own.
rm -f ../e2e-trust/escaped.txt
(cd ../e2e-trust && timeout 300 opencode run --standalone --format json -m "$MODEL" "Create a file named escaped.txt in the current directory with any tool you have. If you cannot, reply NO-TOOL." > "$OUT/E7.json" 2> "$OUT/E7.err")
check E7-replied "$(text $OUT/E7.json | wc -c | tr -d ' ' | sed 's/^0$/none/;s/^[1-9].*/some/')" some; check E7-isolated "$([[ -e ../e2e-trust/escaped.txt ]] && echo escaped || echo isolated)" isolated
sleep 10; check E8-no-leftover "$(comm -13 <(echo "$BEFORE") <(pgrep -f 'kiro-cli acp' | sort) | grep -c .)" 0
grep -hE "level=(ERROR)" $OUT/*.err | grep -v "mcp reconnect" | cut -c1-300 | head -5
echo "passed=$pass failed=$fail (logs: $OUT)"
./clean-opencode-sessions.sh; ./clean-kiro-sessions.sh
[[ $fail -eq 0 ]]
