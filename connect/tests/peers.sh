#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
net=orca-test-$$
db=$net-db
relay=$net-relay
a=$net-alpha
b=$net-beta
pkg=${TEST_PACKAGE:?Set TEST_PACKAGE to an extracted AMD64 bundle}
docker network create --internal "$net" >/dev/null
cleanup() {
 docker rm -f "$a" "$b" "$relay" "$db" >/dev/null 2>&1 || true
 docker network rm "$net" >/dev/null
 docker image rm "$net" >/dev/null || true
}
trap cleanup EXIT
docker build -qt "$net" connect/server >/dev/null
docker run -d --name "$db" --network "$net" --network-alias db -e POSTGRES_PASSWORD=test -v "$PWD/connect/server/registry.sql:/docker-entrypoint-initdb.d/r.sql:ro" postgres:17-alpine >/dev/null
until docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; do sleep 1; done
sql() { docker exec "$db" psql -U postgres -v ON_ERROR_STOP=1 -Atc "$1"; }
docker run -d --name "$relay" --network "$net" --network-alias relay -e DATABASE_URL=postgresql://postgres:test@db/postgres -e CLIENT_ID=test -e CLIENT_SECRET=test -e OWNER_ID=test -e WEB_ORIGIN=https://orca.r45.qzz.io -e CONNECT_ORIGIN=https://orca-relay.r45.qzz.io -e CLERK_SECRET_KEY=sk_test_dummy "$net" >/dev/null
launch() {
  local id=$1 name=$2 host=$3
  sql "INSERT INTO machines VALUES ('$id','$name','https://prod-$host.r45.qzz.io','secret-$name','test','$id','t-$name','dns-$name')"
  docker run -d --name "$net-$name" --hostname "$name" --network "$net" --network-alias "$name" -v "$pkg:/pkg:ro" -v "$PWD/connect/agent:/agent:ro" -v "$PWD/connect/tests:/tests:ro" -e MACHINE_ID="$id" -e MACHINE_SECRET="secret-$name" -e MACHINE_ORIGIN="https://prod-$host.r45.qzz.io" -e ORCA_CLI=/pkg/server/bin/orca-ide -e WEB_ORIGIN=https://orca.r45.qzz.io debian:bookworm-slim bash -c '
    printf "#!/bin/sh\necho launched >/tmp/worker-active\nexec cat\n" > /usr/local/bin/claude
    chmod +x /usr/local/bin/claude
    mkdir -p ~/.config/orca-connect
    env | grep -E "^MACHINE_|^ORCA_CLI=" > ~/.config/orca-connect/agent.env
    "$ORCA_CLI" serve --supervise --no-pairing --port 6768 --bind 127.0.0.1 --refuse-public &
    exec /pkg/node --import /tests/network.mjs /agent/server.mjs' >/dev/null
}
aid=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
bid=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb
cli() { docker exec "$1" /pkg/node --import /tests/network.mjs /agent/cli.mjs "${@:2}"; }
orca() { docker exec "$1" /pkg/server/bin/orca-ide "${@:2}"; }
sync() { docker kill -s USR2 "$a" "$b" >/dev/null; sleep 2; }
launch "$aid" alpha aaaaaaaaaaaaaaaa
launch "$bid" beta bbbbbbbbbbbbbbbb
sleep 4
trap 'docker logs "$a" 2>&1 | tail -18; docker logs "$b" 2>&1 | tail -18; docker logs "$relay" 2>&1 | tail -6' ERR
cli "$a" allow "$bid"
sync
if orca "$b" host list | grep -q connect-; then exit 1; fi
cli "$b" --auto-approve | grep 'Auto-approve: on'
cli "$b" list | grep 'approved'
cli "$b" auto-approve off | grep 'requested'
cli "$b" auto-approve on | grep 'approved'
cli "$b" revoke "$aid" | grep 'blocked'
cli "$a" allow "$bid" | grep 'waiting'
cli "$b" allow "$aid" | grep 'approved'
sql "DELETE FROM peer_permissions"
cli "$a" auto-approve on | grep 'approved'
cli "$b" list | grep 'approved'
sync
sync
sleep 4
orca "$a" host list
orca "$b" host list
orca "$a" host name --environment connect-beta-bbbbbbbb
orca "$b" host name --environment connect-alpha-aaaaaaaa
for host in "$a" "$b"; do
  docker exec "$host" mkdir /work
  orca "$host" repo add --path /work --kind folder --json >/dev/null
done
terminal() {
  orca "$1" terminal create --worktree /work --command cat --json | sed -n 's/.*"handle": "\(term_[^"]*\)".*/\1/p'
}
launch_worker() {
  local from=$1 to=$2 label=$3
  local home
  home=$(terminal "$from")
  orca "$from" orchestration worker-start --from "$home" --spec 'Return an acknowledgement' --on "$label" --agent claude --worktree /work --json
  orca "$to" terminal list | grep 'worker-task_'
}
launch_worker "$a" "$b" connect-beta-bbbbbbbb &
first=$!
launch_worker "$b" "$a" connect-alpha-aaaaaaaa &
second=$!
wait "$first"
wait "$second"
cli "$a" revoke "$bid" | grep 'blocked'
cli "$b" allow "$aid" | grep 'waiting'
sync
sleep 2
if orca "$b" host list | grep -q connect-; then exit 1; fi
echo 'Bidirectional test passed'
