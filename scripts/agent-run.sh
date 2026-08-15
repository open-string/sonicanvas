#!/bin/bash
# 用法: agent-run.sh "<command>" [timeoutSec]  — 经 term-agent 执行，返回输出
CMD="$1"
TMO="${2:-30}"
SEQ=$$$(date +%N | tail -c 5)
rm -f "/tmp/wavway-agent.out.$SEQ"
echo "$SEQ|$CMD" > /tmp/wavway-agent.in
for i in $(seq 1 $((TMO * 4))); do
  if [ -f "/tmp/wavway-agent.out.$SEQ" ] && grep -q "__DONE__" "/tmp/wavway-agent.out.$SEQ" 2>/dev/null; then
    cat "/tmp/wavway-agent.out.$SEQ"
    rm -f "/tmp/wavway-agent.out.$SEQ"
    exit 0
  fi
  sleep 0.25
done
echo "AGENT_TIMEOUT"
exit 1
