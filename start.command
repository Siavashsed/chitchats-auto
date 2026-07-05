#!/bin/zsh
# Order Router (chitchats-auto) launcher. Double-click to start the server.
# Powered By Nexus V22 / Kavalsia Inc.
cd "$(dirname "$0")"

PORT="${PORT:-4605}"

# Already running on this port? Just open the dashboard.
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Order Router already running on :$PORT"
  open "http://localhost:$PORT"
  exit 0
fi

echo "Starting Order Router (Dalmend Ship) on :$PORT ..."
# Launch detached, log to server.log, open dashboard once it answers.
nohup node server.js > server.log 2>&1 &
PID=$!
echo $PID > server.pid

for i in {1..30}; do
  if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Up (pid $PID). Opening dashboard..."
    open "http://localhost:$PORT"
    exit 0
  fi
  sleep 0.3
done

echo "Server did not come up in time. Check server.log:"
tail -n 20 server.log
exit 1
