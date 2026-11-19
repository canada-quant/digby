#!/bin/sh
# digby-redis entrypoint: a `redis-server …` command started as root fixes the
# ownership of /data and drops to the redis user (uid 999), like the image it
# replaces. Anything else (redis-cli, a shell) runs as given.
set -e
if [ "${1#-}" != "$1" ] || [ "${1%.conf}" != "$1" ]; then set -- redis-server "$@"; fi
if [ "$1" = 'redis-server' ] && [ "$(id -u)" = '0' ]; then
  find . \! -user redis -exec chown redis '{}' + 2>/dev/null || true
  exec setpriv --reuid=redis --regid=redis --init-groups "$0" "$@"
fi
exec "$@"
