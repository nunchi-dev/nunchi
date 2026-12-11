#!/bin/sh
# Checks, with the real Redis, what the server does about data that is deleted. It starts both in a
# Compose project of its own, nunchi-check, on a port that is free, so it can run beside the server
# that README.md starts. When it ends, however it does, nothing is left of the project.
#
#   sh deploy/check.sh
set -eu

# What is set for another server is not for this one.
for name in $(env | sed -n 's/^\(NUNCHI_[A-Z_]*\)=.*/\1/p'); do unset "$name"; done

page=https://localhost:8443 # the origin of the server's page, wherever its port is published
dir="$(mktemp -d)"
: >"$dir/env"
cat >"$dir/check.yml" <<'EOF'
services:
  server:
    image: nunchi-check:local
    ports: !override
      - "127.0.0.1::8443/tcp"
EOF
compose() {
  docker compose -p nunchi-check --env-file "$dir/env" \
    -f "$(dirname "$0")/docker-compose.yml" -f "$dir/check.yml" "$@"
}
redis() { compose exec -T redis redis-cli "$@" | tr -d '\r'; }
persistence() { redis INFO persistence | sed -n "s/^$1://p"; }
# visit NAME METHOD PATH: the status of a request of a visitor.
visit() {
  curl -ks -o "$dir/answer" -w '%{http_code}' -b "$dir/$1" -c "$dir/$1" -X "$2" \
    -H "Origin: $page" -H 'Content-Type: application/json' "https://$(compose port server 8443)$3"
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
remove() {
  # Compose stops at a signal, whatever the shell does with it: once more then.
  for _ in 1 2 3; do
    if compose down -v --remove-orphans >/dev/null 2>&1; then break; fi
  done
  docker image rm nunchi-check:local >/dev/null 2>&1 || true
}
end() {
  status=$?
  trap - EXIT
  trap '' HUP INT TERM
  [ "$status" = 0 ] || compose logs --tail 100 || true
  echo "--- removing the project"
  remove
  rm -r "$dir"
  exit "$status"
}
trap end EXIT
trap 'exit 1' HUP INT TERM

echo "--- the server"
remove # what is left of a run that was killed
compose up -d --build --wait

echo "--- Redis's append-only file"
expect "Redis has one" "$(persistence aof_enabled)" 1
rewritten() { [ "$(persistence aof_rewrites)" -ge 1 ] && [ "$(persistence aof_rewrite_in_progress)" = 0 ]; }
eventually "the server had it written anew" rewritten
expect "which went well" "$(persistence aof_last_bgrewrite_status)" ok

echo "--- a Redis without memory"
memory="$(redis CONFIG GET maxmemory | sed -n 2p)"
expect "a visit" "$(visit one POST /session)" 200
sid="$(sed 's/.*"sid":"\([^"]*\)".*/\1/' "$dir/answer")"
left() { redis --scan --pattern "nunchi:sess:{$sid}*" | sed 's/.*://' | sort | tr '\n' ' '; }
redis CONFIG SET maxmemory 1 # byte
expect "a new visit then" "$(visit two POST /session)" 500
expect "the deletion of the first one" "$(visit one DELETE /v1/report)" 200
expect "what is left of it until the feed is told" "$(left)" "deleting tokens "
compose restart server
compose up -d --wait server
expect "a server that starts then answers" "$(visit two GET /healthz)" 200
redis CONFIG SET maxmemory "$memory"
expect "a new visit once there is memory" "$(visit two POST /session)" 200
told() { compose exec -T server wget -qO- http://127.0.0.1:9443/admin/v1/bundles | grep -q "\"sid\":\"$sid\"[^}]*\"type\":\"deleted\""; }
eventually "the bundle feed is told of the deletion" told
gone() { [ -z "$(left)" ]; }
eventually "nothing is left of the visit" gone

echo "--- what a Redis that died leaves"
compose exec -T redis touch /data/temp-rewriteaof-bg-1.aof /data/temp-2.rdb
compose restart redis
compose up -d --wait
expect "its files are gone" "$(compose exec -T redis sh -c 'ls /data | grep temp- || true')" ""
expect "the visits are there" "$(visit two GET /v1/report)" 200
expect "Redis runs as its own user" "$(compose exec -T redis stat -c %U /proc/1 | tr -d '\r')" redis
