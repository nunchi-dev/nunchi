#!/bin/sh
# Checks, with the real Redis, what the server does about data that is deleted. Compose is up
# (README.md), and nobody else uses it: a Redis without memory answers no new visit for a while.
#
#   sh deploy/check.sh
set -eu

page=https://localhost:8443
dir="$(mktemp -d)"
compose() { docker compose -f "$(dirname "$0")/docker-compose.yml" "$@"; }
redis() { compose exec -T redis redis-cli "$@" | tr -d '\r'; }
persistence() { redis INFO persistence | sed -n "s/^$1://p"; }
# visit NAME CURL-ARGUMENT...: the status of a request of a visitor.
visit() {
  jar="$dir/$1"
  shift
  curl -ks -o "$dir/answer" -w '%{http_code}' -b "$jar" -c "$jar" -H "Origin: $page" -H 'Content-Type: application/json' "$@"
}
expect() {
  if [ "$2" = "$3" ]; then echo "ok   $1"; else
    echo "FAIL $1: $2, want $3"
    exit 1
  fi
}
# eventually WHAT COMMAND...: the command succeeds within two minutes.
eventually() {
  what="$1"
  shift
  for _ in $(seq 120); do
    if "$@" >/dev/null 2>&1; then
      echo "ok   $what"
      return
    fi
    sleep 1
  done
  echo "FAIL $what: not within two minutes"
  exit 1
}

echo "--- Redis's append-only file"
expect "Redis has one" "$(persistence aof_enabled)" 1
rewritten() { [ "$(persistence aof_rewrites)" -ge 1 ] && [ "$(persistence aof_rewrite_in_progress)" = 0 ]; }
eventually "the server had it written anew" rewritten
expect "which went well" "$(persistence aof_last_bgrewrite_status)" ok

echo "--- a Redis without memory"
expect "a visit" "$(visit one -X POST "$page/session")" 200
sid="$(sed 's/.*"sid":"\([^"]*\)".*/\1/' "$dir/answer")"
redis CONFIG SET maxmemory 1 # byte
expect "a new visit then" "$(visit two -X POST "$page/session")" 500
expect "the deletion of the first one" "$(visit one -X DELETE "$page/v1/report")" 200
expect "what is left of it, but for the mark of its deletion" \
  "$(redis --scan --pattern "nunchi:sess:{$sid}*")" "nunchi:sess:{$sid}:deleting"
compose restart server
compose up -d --wait server
expect "a server that starts then answers" "$(visit two "$page/healthz")" 200
redis CONFIG SET maxmemory 1gb
expect "a new visit once there is memory" "$(visit two -X POST "$page/session")" 200
told() { compose exec -T server wget -qO- http://127.0.0.1:9443/admin/v1/bundles | grep -q "\"sid\":\"$sid\"[^}]*\"type\":\"deleted\""; }
eventually "the bundle feed is told of the deletion" told
expect "what is left of the visit" "$(redis --scan --pattern "nunchi:sess:{$sid}*")" ""

echo "--- what a Redis that died leaves"
compose exec -T redis touch /data/temp-rewriteaof-bg-1.aof /data/temp-2.rdb
compose restart redis
compose up -d --wait
expect "its files are gone" "$(compose exec -T redis sh -c 'ls /data | grep temp- || true')" ""
expect "the visits are there" "$(visit two "$page/v1/report")" 200
expect "Redis runs as its own user" "$(compose exec -T redis stat -c %U /proc/1 | tr -d '\r')" redis
rm -r "$dir"
