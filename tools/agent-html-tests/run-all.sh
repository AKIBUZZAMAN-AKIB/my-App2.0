#!/usr/bin/env bash
# Runs every agent.html UI check file and writes each one's output to $OUT/<name>.txt.
# Usage: OUT=/tmp/agent-html-out tools/agent-html-tests/run-all.sh [names...]
set -u
cd "$(dirname "$0")/../.."
OUT=${OUT:-${TMPDIR:-/tmp}/agent-html-tests}
export URL_=${URL_:-file://$PWD/www/agent.html}
mkdir -p "$OUT"
NAMES=("$@")
[ ${#NAMES[@]} -eq 0 ] && NAMES=(subagents subagent-graph-fixes subagent-advanced subagent-swarm subagent-swarm-explorer explorer-groups-rules swarm-tab subagent-view no-null-text agent-view team-graph s1 files feat ui2 v2 r3 vault render genui folders tools turnbar stream controls memory context-tree context-policy swarm topology-groups steer profit-mini-app miniapp-agent-wiring workflows)
fail=0
for n in "${NAMES[@]}"; do
  # SHOT is opt-in (suites screenshot only when SHOT=1); never force SHOT=0,
  # which JS reads as a truthy string. timeout -k escalates to SIGKILL so a
  # hung suite cannot orphan its Chromium into the next suite's run.
  timeout -k 15 1500 node "tools/agent-html-tests/$n.js" > "$OUT/$n.txt" 2>&1
  code=$?
  line=$(grep -E "passed" "$OUT/$n.txt" | tail -1)
  echo "$n: exit $code :: ${line:-no summary}"
  [ $code -ne 0 ] && fail=1
done
exit $fail
