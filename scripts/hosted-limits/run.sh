#!/bin/bash
# Local check of the hosted connector's limits (src/http.ts "Limits"). Starts a stand-in
# for porkbun.com on 127.0.0.1:9001 and the built connector on 127.0.0.1:8787, replays
# ordinary requests and the reported denial-of-service requests, and stops both.
# Contacts nothing outside this machine. Run `npm run build` first.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
LOG="$(mktemp)"
node "$HERE/mock.mjs" & MOCK=$!
( cd "$ROOT" && PORT=8787 HOST=127.0.0.1 PORKBUN_BASE_URL=http://127.0.0.1:9001/api/json/v3 PORKBUN_DOCS_BASE=http://127.0.0.1:9001 MCP_PUBLIC_URL=http://127.0.0.1:8787 MCP_BODY_MS=3000 exec node --max-old-space-size=384 dist/http.js ) > "$LOG" 2>&1 & SRV=$!
for i in $(seq 1 50); do curl -s -o /dev/null http://127.0.0.1:8787/health && break; sleep 0.2; done
node "$HERE/test.mjs"; RC=$?
kill $SRV $MOCK 2>/dev/null
grep -v "mcp_event\| POST \| GET \|hosted connector on" "$LOG" | tail -8
rm -f "$LOG"
exit $RC
