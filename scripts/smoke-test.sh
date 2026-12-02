#!/usr/bin/env bash
# Builds the image and checks it boots the way it does on Northflank.
#
# `docker run --init` puts tini at PID 1, so the image's entrypoint is not
# PID 1 and skips s6, the same as under Northflank's env-injector. The test
# passes when the wrapper's login works, the dashboard is reachable through the
# proxy, and neither Hermes process is crash-looping.
#
# Usage: scripts/smoke-test.sh [HERMES_VERSION]   (default: the Dockerfile's)
set -euo pipefail

VERSION="${1:-}"
IMAGE="hermes-northflank-smoke"
NAME="hermes-smoke-$$"
VOLUME="hermes-smoke-data-$$"
PORT="${SMOKE_PORT:-18080}"
BASE="http://127.0.0.1:${PORT}"
PASSWORD="smoke-test-password"
JAR="$(mktemp)"

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    echo "::group::container logs (last 200 lines)"
    docker logs --tail 200 "$NAME" 2>&1 || true
    echo "::endgroup::"
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -f "$JAR"
  exit "$code"
}
trap cleanup EXIT

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }

echo "Building ${IMAGE} ${VERSION:+(HERMES_VERSION=${VERSION})}"
docker build -t "$IMAGE" ${VERSION:+--build-arg HERMES_VERSION="$VERSION"} .

docker volume create "$VOLUME" >/dev/null
docker run -d --init --name "$NAME" -p "${PORT}:8080" \
  -e SETUP_PASSWORD="$PASSWORD" -e SETUP_SESSION_SECRET=smoke \
  -v "${VOLUME}:/opt/data" "$IMAGE" >/dev/null

health() { curl -fsS --max-time 5 "${BASE}/healthz" 2>/dev/null || true; }

echo "Waiting for the dashboard and gateway (up to 300s)..."
ready=""
for _ in $(seq 1 100); do
  h="$(health)"
  if [ -n "$h" ] && echo "$h" | jq -e '.dashboard.reachable and .gateway.process.running' >/dev/null; then
    ready="$h"
    break
  fi
  if [ -n "$h" ] && echo "$h" | jq -e '.dashboard.process.fatal or .gateway.process.fatal' >/dev/null; then
    fail "a Hermes process stopped with a fatal error: $h"
  fi
  [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = "true" ] || fail "container exited"
  sleep 3
done
[ -n "$ready" ] || fail "not ready after 300s; last /healthz: $(health)"
echo "Ready: $(echo "$ready" | jq -c '{hermesVersion, gateway: .gateway.state, restarts: [.dashboard.process.restarts, .gateway.process.restarts]}')"

code="$(curl -s -o /dev/null -w '%{http_code}' -c "$JAR" -H "Origin: ${BASE}" \
  --data-urlencode "password=${PASSWORD}" --data-urlencode "next=/" "${BASE}/login")"
[ "$code" = "303" ] || fail "login returned HTTP $code, expected 303"

status="$(curl -fsS -b "$JAR" "${BASE}/setup/api/status")" || fail "/setup/api/status failed"
echo "$status" | jq -e '.hermesVersion != null' >/dev/null || fail "dashboard /api/status not reachable through the wrapper"

code="$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -H 'Accept: text/html' "${BASE}/chat")"
[ "$code" = "200" ] || fail "proxied dashboard page /chat returned HTTP $code"

# A process that starts and then dies would show up as a growing restart count.
before="$(echo "$ready" | jq '[.dashboard.process.restarts, .gateway.process.restarts]')"
sleep 30
after="$(health | jq '[.dashboard.process.restarts, .gateway.process.restarts]')"
[ "$before" = "$after" ] || fail "restart count changed from $before to $after (crash loop)"

echo "SMOKE PASS: Hermes $(echo "$ready" | jq -r .hermesVersion)"
