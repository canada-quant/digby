#!/bin/sh
# digby-coding-runner entrypoint — node:20's contract: run the arguments as a
# command, or under node when the first one is a flag (`-e …`), is not a
# command, or is a non-executable file (`app.js`). The harness always passes a
# command (`sleep infinity`, `bash -lc …`), so for it this is a plain exec.
set -e
case "$1" in
  -*) set -- node "$@" ;;
  *) if [ -z "$(command -v "$1")" ] || { [ -f "$1" ] && [ ! -x "$1" ]; }; then set -- node "$@"; fi ;;
esac
exec "$@"
