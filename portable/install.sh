#!/bin/sh
set -eu

src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
bin_dir=${1:-"$HOME/.local/bin"}

for name in context-archive context-archive-mcp; do
  case $name in
    context-archive) script="$src/bin/ca.mjs";;
    context-archive-mcp) script="$src/bin/mcp.mjs";;
  esac
  destination="$bin_dir/$name"
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    if [ ! -L "$destination" ] || [ "$(readlink "$destination")" != "$script" ]; then
      >&2 printf 'Already exists: %s\n' "$destination"
      exit 1
    fi
  fi
done

mkdir -p "$bin_dir"
chmod +x "$src/bin/ca.mjs" "$src/bin/mcp.mjs"
[ -L "$bin_dir/context-archive" ] || ln -s "$src/bin/ca.mjs" "$bin_dir/context-archive"
[ -L "$bin_dir/context-archive-mcp" ] || ln -s "$src/bin/mcp.mjs" "$bin_dir/context-archive-mcp"
printf 'Added context-archive commands to %s\n' "$bin_dir"
