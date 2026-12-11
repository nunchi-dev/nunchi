#!/bin/sh
# Temporary: shows what Docker and Compose make of the worker when the server's container changes.
c() { docker compose -f deploy/docker-compose.yml "$@"; }
w() {
  c ps -a --format '{{.Service}}: {{.State}}, {{.Status}}'
  docker inspect -f '{{.State.Status}} {{.State.ExitCode}} "{{.State.Error}}" restarts={{.RestartCount}} {{.HostConfig.NetworkMode}} started={{.State.StartedAt}}' nunchi-worker-1
  docker inspect -f 'server {{.Id}} {{.State.Status}} started={{.State.StartedAt}}' nunchi-server-1
  docker exec nunchi-worker-1 sh -c 'grep -c : /proc/net/dev; wget -qO- -T 3 "http://127.0.0.1:9443/admin/v1/bundles?limit=1" | head -c 60; echo'
}
docker version --format '{{.Server.Version}}'
docker compose version
echo "=== at first"
w
docker exec nunchi-worker-1 sh -c 'id; ps -o pid,user,args; ls -la /work /var/lib/nunchi-analysis; touch /x; cat /proc/1/status | grep -i "cap\|NoNewPrivs\|Threads"; cat /sys/fs/cgroup/pids.current /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max'
docker stats --no-stream
echo "=== compose restart server"
c restart server
sleep 3
w
echo "=== docker restart server"
docker restart nunchi-server-1
sleep 5
w
sleep 75
w
echo "=== the server crashes"
sudo kill -9 "$(docker inspect -f '{{.State.Pid}}' nunchi-server-1)"
sleep 5
w
sleep 75
w
echo "=== the server is stopped for long"
docker stop nunchi-server-1
sleep 80
w
docker start nunchi-server-1
sleep 10
w
c up -d --wait
w
echo "=== the server is recreated by up -d"
NUNCHI_PROBE_SECRET=0123456789012345678901234567890123456789 c up -d --wait
w
echo "=== the server is recreated by up -d server"
c up -d --wait server
sleep 5
w
sleep 75
w
echo "=== up -d after that"
c up -d --wait
w
echo "=== Docker is restarted"
sudo systemctl restart docker
sleep 30
w
c up -d --wait
w
c logs worker | tail -60
exit 0
