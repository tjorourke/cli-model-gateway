#!/bin/sh
# gemini-web launcher. Runs bin/gemini-web.js from the directory this script lives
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
exec node "$dir/bin/gemini-web.js" "$@"
