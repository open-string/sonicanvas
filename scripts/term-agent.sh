#!/bin/bash
# wavway term-agent — 在 Terminal.app 中运行（持有音频权限），供 ZCode 侧远程执行命令。
# 用法: bash scripts/term-agent.sh
# 协议: echo "<seq>|<command>" > /tmp/wavway-agent.in
#       结果写入 /tmp/wavway-agent.out.<seq>，末行 __DONE__<exitcode>
FIFO_IN=/tmp/wavway-agent.in
mkdir -p /tmp/wavway-agent
[ -p "$FIFO_IN" ] || mkfifo "$FIFO_IN"
echo "wavway term-agent 就绪（pid $$）— 等待命令中…（Ctrl-C 退出）"
while true; do
  line=$(cat "$FIFO_IN" 2>/dev/null) || break
  [ -z "$line" ] && continue
  seq="${line%%|*}"
  cmd="${line#*|}"
  [ -z "$cmd" ] && continue
  echo "[$(date +%T)] #$seq $cmd"
  bash -c "$cmd" > "/tmp/wavway-agent.out.$seq" 2>&1
  echo "__DONE__$?" >> "/tmp/wavway-agent.out.$seq"
done
