#!/bin/sh
# grok-web launcher. Runs bin/grok-web.js from the directory this script lives
# in, following symlinks, so it can be linked from a directory on PATH.
self="$0"
while [ -L "$self" ]; do
  target="$(readlink "$self")"
  case "$target" in
    /*) self="$target" ;;
    *) self="$(dirname "$self")/$target" ;;
  esac
done
dir="$(cd "$(dirname "$self")" && pwd)"
exec node "$dir/bin/grok-web.js" "$@"
