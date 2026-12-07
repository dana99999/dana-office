#!/bin/zsh
# LaunchAgent 진입점 — 이전 재시작에서 남은 다나오피스 next-server를 먼저 정리 (남으면 같은 DB로 옛 코드가 작업을 가로챔)
cd /Users/gimhyotae/dana-office
mine() { for p in $(pgrep -f '^next-server'); do [ "$(lsof -a -p $p -d cwd -Fn 2>/dev/null | grep ^n)" = "n/Users/gimhyotae/dana-office" ] && echo $p; done; }
old=($(mine)); echo "[start.sh] $(date) cleanup: ${old[*]}"
[ ${#old} -gt 0 ] && kill ${old[@]} 2>/dev/null && sleep 2
for p in $(mine); do kill -9 $p 2>/dev/null; done
( for i in $(seq 1 30); do sleep 2; curl -sf -o /dev/null http://127.0.0.1:3400/api/office/boot && { echo "[start.sh] world booted"; break; }; done ) &
exec ./node_modules/.bin/next start -H 0.0.0.0 -p 3400
