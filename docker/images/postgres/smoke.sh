#!/usr/bin/env bash
# Smoke test for digby-postgres. Usage: smoke.sh <image> [legacy-image]
#  1. a fresh volume initialises with the stack's own credentials; pgvector and
#     an HNSW index work; pg_isready answers; the server runs as uid 999.
#  2. UPGRADE: a volume initialised by the image this replaces
#     (pgvector/pgvector:pg16) starts unchanged — rows, text-index order,
#     vector search, collation, and an amcheck B-tree check.
set -euo pipefail
IMG=${1:?image}; LEGACY=${2:-pgvector/pgvector:pg16}
n=digby-pg-smoke-$$; v1=$n-fresh; v2=$n-upgrade
cleanup() { docker rm -f $n $n-old $n-new >/dev/null 2>&1 || true; docker volume rm $v1 $v2 >/dev/null 2>&1 || true; }
trap cleanup EXIT
# Ready = the REAL server answers on TCP. Both this image and the one it
# replaces run a temporary first-run init server with listen_addresses='' (the
# upstream image's answers on the default unix socket before POSTGRES_DB exists),
# so a socket-only pg_isready can pass against it and the next query races the
# init server's shutdown. Only the final server listens on TCP.
wait_ready() { for _ in $(seq 1 90); do docker exec "$1" pg_isready -h 127.0.0.1 -p 5432 -U admin -d admin_db >/dev/null 2>&1 && return 0; sleep 1; done; docker logs "$1"; return 1; }
q() { docker exec "$1" psql -v ON_ERROR_STOP=1 -U admin -d admin_db -tAc "$2"; }
ENV=(-e POSTGRES_USER=admin -e POSTGRES_PASSWORD=smoke -e POSTGRES_DB=admin_db)

docker run -d --name $n "${ENV[@]}" -v $v1:/var/lib/postgresql/data "$IMG" >/dev/null
wait_ready $n
q $n "CREATE EXTENSION vector; CREATE TABLE t(id int, e vector(3)); INSERT INTO t VALUES (1,'[1,2,3]'),(2,'[3,2,1]'); CREATE INDEX ON t USING hnsw (e vector_cosine_ops);" >/dev/null
[ "$(q $n "SELECT id FROM t ORDER BY e <=> '[1,2,3]' LIMIT 1")" = 1 ] || { echo 'vector search failed'; exit 1; }
[ "$(docker exec $n sh -c 'grep ^Uid /proc/1/status' | awk '{print $2}')" = 999 ] || { echo 'server not uid 999'; exit 1; }
echo "fresh volume: ok (pgvector $(q $n "SELECT extversion FROM pg_extension WHERE extname='vector'"))"

docker run -d --name $n-old "${ENV[@]}" -v $v2:/var/lib/postgresql/data "$LEGACY" >/dev/null
wait_ready $n-old
q $n-old "CREATE EXTENSION vector; CREATE TABLE docs(id int primary key, name text, e vector(3)); INSERT INTO docs SELECT g, 'n'||g, ARRAY[g,1,1]::vector FROM generate_series(1,500) g; CREATE INDEX docs_name_idx ON docs(name); CREATE INDEX ON docs USING hnsw (e vector_cosine_ops);" >/dev/null
docker stop $n-old >/dev/null
docker run -d --name $n-new "${ENV[@]}" -v $v2:/var/lib/postgresql/data "$IMG" >/dev/null
wait_ready $n-new
[ "$(q $n-new 'SELECT count(*) FROM docs')" = 500 ] || { echo 'rows lost'; exit 1; }
[ "$(q $n-new "SELECT name FROM docs WHERE name > 'n49' ORDER BY name LIMIT 1")" = n490 ] || { echo 'text order changed'; exit 1; }
[ "$(q $n-new "SELECT id FROM docs ORDER BY e <=> '[250,1,1]' LIMIT 1")" = 250 ] || { echo 'vector search changed'; exit 1; }
q $n-new "CREATE EXTENSION IF NOT EXISTS amcheck; SELECT bt_index_check('docs_name_idx'::regclass, true);" >/dev/null
echo "upgrade from $LEGACY: ok"
