#!/usr/bin/env bash
# Ship an update to the hosted MCP connector.
#
#   sudo bash /opt/porkbun-mcp/app/deploy/deploy.sh            # latest main
#   sudo bash /opt/porkbun-mcp/app/deploy/deploy.sh 3a83903    # a specific commit (or tag)
#
# Pulls, builds, restarts, and health-checks. If the new build does not come up
# healthy it rebuilds and restarts the previous commit, so a bad deploy costs a
# few seconds instead of an outage. The service is stateless, so a restart drops
# no user sessions — clients simply retry the request.
set -euo pipefail

APP=/opt/porkbun-mcp/app
BASE=/opt/porkbun-mcp
SVC=porkbun-mcp
USER_NAME=porkbun-mcp
ENV_FILE=/etc/porkbun-mcp.env
TARGET="${1:-origin/main}"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root"
[ -d "$APP/.git" ] || die "$APP is not a checkout — run setup.sh first"

as_svc() { sudo -u "$USER_NAME" env HOME="$BASE" "$@"; }
# Every git call runs as the checkout's owner: git refuses to touch a repository
# owned by another user ("detected dubious ownership"), root included.
g() { as_svc git -C "$APP" "$@"; }

PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)"; PORT="${PORT:-8787}"
# A second process on this box, when SECOND_PORT is set in the env file (e.g. SECOND_PORT=8788):
# the same build and settings, listening on that port, as unit $SVC-2. The load balancer has both
# ports as targets, and a deploy restarts them one at a time, each only after the other answers
# /health, so a deploy (or one process dying) is no longer an outage. Leave it unset for one process.
SECOND_PORT="$(grep -E '^SECOND_PORT=' "$ENV_FILE" | cut -d= -f2 || true)"
# Seconds to leave between restarting the first process and the second. A restarted process
# answers /health here at once, but the load balancer sends it nothing until it has passed
# "healthy threshold" checks in a row: restart the second before that and both are out.
# Set to the target group's health check interval x healthy threshold, plus a few seconds.
ROLL_WAIT_S="$(grep -E '^ROLL_WAIT_S=' "$ENV_FILE" | cut -d= -f2 || true)"; ROLL_WAIT_S="${ROLL_WAIT_S:-0}"

healthy_on() {
	for i in $(seq 1 30); do
		curl -fsS "http://127.0.0.1:$1/health" >/dev/null 2>&1 && return 0
		sleep 1
	done
	return 1
}

healthy() {
	healthy_on "$PORT" || return 1
	[ -z "$SECOND_PORT" ] || healthy_on "$SECOND_PORT"
}

build_and_restart() {
	as_svc npm ci --no-audit --no-fund || return 1
	as_svc npm run build || return 1
	as_svc npm prune --omit=dev --no-audit --no-fund || return 1
	[ -f "$APP/dist/http.js" ] || return 1
	# A commit from before the second process existed (a rollback to one) has no --port
	# argument: its second unit would fight the first for the same port, for ever. Take the
	# second process out and carry on with one.
	if [ -n "$SECOND_PORT" ] && ! grep -q -- '--port=' "$APP/src/http.ts"; then
		log "This commit has no --port support: running one process"
		systemctl disable --now "$SVC-2" >/dev/null 2>&1 || true
		rm -f "/etc/systemd/system/$SVC-2.service"
		SECOND_PORT=""
	fi
	# The unit ships in the repo; pick up any change to it.
	install -m 0644 "$APP/deploy/porkbun-mcp.service" "/etc/systemd/system/$SVC.service"
	if [ -n "$SECOND_PORT" ]; then
		# The second unit is the first with a port argument, written here so the two cannot drift.
		sed -e "s#^Description=.*#& (second process, port $SECOND_PORT)#" \
		    -e "s#dist/http.js\$#dist/http.js --port=$SECOND_PORT#" \
		    "$APP/deploy/porkbun-mcp.service" > "/etc/systemd/system/$SVC-2.service"
		chmod 0644 "/etc/systemd/system/$SVC-2.service"
		grep -q -- "--port=$SECOND_PORT" "/etc/systemd/system/$SVC-2.service" || return 1
		# A unit systemd would refuse is caught here, before anything is restarted.
		if command -v systemd-analyze >/dev/null 2>&1; then
			systemd-analyze verify "/etc/systemd/system/$SVC-2.service" 2>&1 | grep -iE "$SVC-2.service:.*(unknown|invalid|failed|error)" && return 1
		fi
	fi
	systemctl daemon-reload
	systemctl restart "$SVC"
	if [ -n "$SECOND_PORT" ]; then
		# One at a time: the second keeps serving while the first restarts, and is only
		# restarted once the first answers again.
		healthy_on "$PORT" || return 1
		if [ "$ROLL_WAIT_S" -gt 0 ] 2>/dev/null && systemctl is-active --quiet "$SVC-2"; then
			log "Waiting ${ROLL_WAIT_S}s for the load balancer to take the first process back"
			sleep "$ROLL_WAIT_S"
		fi
		systemctl enable "$SVC-2" >/dev/null 2>&1 || true
		systemctl restart "$SVC-2"
	fi
}

cd "$APP"
PREVIOUS="$(g rev-parse HEAD)"

log "Fetching"
g fetch --tags --prune origin
NEW="$(g rev-parse --verify "$TARGET^{commit}")" || die "unknown target $TARGET"

if [ "$NEW" = "$PREVIOUS" ]; then
	# Same commit: nothing to do, unless asked (--restart as the second argument), or the env
	# file now asks for a second process that is not running. That is how the second process
	# is first turned on: add SECOND_PORT, run this again on the commit already deployed.
	if [ "${2:-}" = "--restart" ] || { [ -n "$SECOND_PORT" ] && ! systemctl is-active --quiet "$SVC-2"; }; then
		log "Already at $(g log --oneline -1): rebuilding and restarting"
		if build_and_restart && healthy; then
			log "Healthy on $(g log --oneline -1)"
			exit 0
		fi
		journalctl -u "$SVC" -n 30 --no-pager || true
		[ -z "$SECOND_PORT" ] || journalctl -u "$SVC-2" -n 30 --no-pager || true
		die "restart on the same commit is NOT healthy; check the journal above"
	fi
	echo "already at $(g log --oneline -1)"; exit 0
fi

log "Deploying $(g log --oneline -1 "$NEW")   (was $(g log --oneline -1 "$PREVIOUS"))"
# --force: the checkout is build output only (settings live in $ENV_FILE), and a
# build can leave a tracked file modified. npm rewrote package-lock.json when its
# version lagged package.json, and a plain checkout then refused to move.
g checkout --quiet --force --detach "$NEW"

if build_and_restart && healthy; then
	log "Healthy on $(g log --oneline -1)"
	exit 0
fi

log "New build is NOT healthy — rolling back to $(g log --oneline -1 "$PREVIOUS")"
journalctl -u "$SVC" -n 30 --no-pager || true
g checkout --quiet --force --detach "$PREVIOUS"
if build_and_restart && healthy; then
	die "rolled back to $(g log --oneline -1); the deploy of $NEW failed"
fi
die "rollback ALSO failed — the service is down; check: journalctl -u $SVC -n 100"
