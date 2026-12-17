#!/bin/sh
# Checks, with the real Redis, what the server does about data that is deleted, and that the worker
# analyses visits, whoever restarts the server, and in whatever order Docker starts the three. It
# starts all three in a Compose project of its own, nunchi-check, on a port that is free, so it can
# run beside the server that README.md starts. When it ends, however it does, nothing is left of the
# project.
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
  worker:
    image: nunchi-check-worker:local
EOF
compose() {
  docker compose -p nunchi-check --env-file "$dir/env" \
    -f "$(dirname "$0")/docker-compose.yml" -f "$dir/check.yml" "$@"
}
redis() { compose exec -T redis redis-cli "$@" | tr -d '\r'; }
persistence() { redis INFO persistence | sed -n "s/^$1://p"; }
# visit NAME METHOD PATH [BODY]: the status of a request of a visitor.
visit() {
  curl -ks -o "$dir/answer" -w '%{http_code}' -b "$dir/$1" -c "$dir/$1" -X "$2" ${4:+-d "$4"} \
    -H "Origin: $page" -H 'Content-Type: application/json' "https://$(compose port server 8443)$3"
}
# answered NAME: a text of the last answer.
answered() { sed "s/.*\"$1\":\"\([^\"]*\)\".*/\1/" "$dir/answer"; }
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
  docker image rm nunchi-check:local nunchi-check-worker:local >/dev/null 2>&1 || true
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

echo "--- the server and the worker"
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
sid="$(answered sid)"
# whose visitor opts in: the bundle feed names only such visits, and must be told when one goes
expect "which is contributed" "$(visit one PUT /v1/report/contribution '{"contribute":true}')" 200
# and one whose visitor does not, of which the feed knows nothing: no store full of data may keep
# either from being deleted.
expect "another visit" "$(visit other POST /session)" 200
other="$(answered sid)"
# left [SID]: what is left of a visit, the first one by default.
left() { redis --scan --pattern "nunchi:sess:{${1:-$sid}}*" | sed 's/.*://' | sort | tr '\n' ' '; }
redis CONFIG SET maxmemory 1 # byte
expect "a new visit then" "$(visit two POST /session)" 500
expect "the deletion of the first one" "$(visit one DELETE /v1/report)" 200
expect "what is left of it until the feed is told" "$(left)" "deleting tokens visitors "
expect "the deletion of the one that is not contributed" "$(visit other DELETE /v1/report)" 200
expect "what is left of that one" "$(left "$other")" "deleting tokens "
compose restart server
compose up -d --wait server
expect "a server that starts then answers" "$(visit two GET /healthz)" 200
redis CONFIG SET maxmemory "$memory"
expect "a new visit once there is memory" "$(visit two POST /session)" 200
told() { compose exec -T server wget -qO- http://127.0.0.1:9443/admin/v1/bundles | grep -q "\"sid\":\"$sid\"[^}]*\"type\":\"deleted\""; }
eventually "the bundle feed is told of the deletion" told
gone() { [ -z "$(left)" ] && [ -z "$(left "$other")" ]; }
eventually "nothing is left of either visit" gone

echo "--- what a Redis that died leaves"
compose exec -T redis touch /data/temp-rewriteaof-bg-1.aof /data/temp-2.rdb
compose restart redis
compose up -d --wait
expect "its files are gone" "$(compose exec -T redis sh -c 'ls /data | grep temp- || true')" ""
expect "the visits are there" "$(visit two GET /v1/report)" 200
expect "Redis runs as its own user" "$(compose exec -T redis stat -c %U /proc/1 | tr -d '\r')" redis

echo "--- the worker"
expect "it runs as its own user" "$(compose exec -T worker id -u | tr -d '\r')" 65532
# What a browser sends that reads nothing of itself, once POST /session is answered.
payload() {
  cat <<EOF
{"payloadVersion": 1, "sid": "$(answered sid)", "nonce": "$(answered nonce)", "mode": "full",
 "payloadId": "00000000-0000-4000-8000-000000000000", "envDigest": "$(printf %064d 0)",
 "sdk": {"version": "0.0.0", "buildHash": "check"}, "registryVersion": "0.3.0",
 "startedAt": "2026-01-01T00:00:00Z", "signals": []}
EOF
}
analysed() { visit "$1" GET /v1/report && grep '"analysis":"current"' "$dir/answer"; }
# analyses NAME WHEN: the worker analyses a visit.
analyses() {
  expect "a visit $2" "$(visit "$1" POST /session)" 200
  expect "what its browser sends" "$(visit "$1" POST /collect "$(payload)")" 200
  eventually "the worker analyses it" analysed "$1"
}
analyses three "to the server"
compose restart server
analyses four "after Compose restarted the server"
docker restart "$(compose ps -q server)"
compose up -d --wait server
analyses five "after Docker restarted the server"

echo "--- a start in no order, as at a boot"
# A machine that boots, or a Docker that starts again, starts the containers in no order and without
# depends_on. A server that starts before Redis listens waits for it: one that ended would leave the
# worker, which starts in the server's network, none to start in.
docker stop "$(compose ps -q worker)" "$(compose ps -q server)" "$(compose ps -q redis)" >/dev/null
started() { docker inspect -f '{{.State.StartedAt}}' "$(compose ps -aq server)"; }
docker start "$(compose ps -aq server)" >/dev/null
first="$(started)"
docker start "$(compose ps -aq worker)" >/dev/null
sleep 3
docker start "$(compose ps -aq redis)" >/dev/null
eventually "the server answers once Redis does" visit six GET /healthz
expect "it waited for Redis, and did not end" "$(started)" "$first"
analyses six "after Docker started all three in its own order"
