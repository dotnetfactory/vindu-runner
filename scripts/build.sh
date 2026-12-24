#!/bin/bash
# Builds dist/vindu for this machine, or dist/vindu-<system> for each system named:
#   bash scripts/build.sh [linux-x64] [linux-arm64] [darwin-arm64]
# Another system than this one needs Bun for it, which bun downloads once.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
# Bun 1.4.3 leaves a copy of itself, 70 MB, in the current folder after each build.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"

# Without the two "no-autoload" options, a .env or bunfig.toml in the folder a person happens to be in changes the program.
build() { bun build --compile --minify --no-compile-autoload-bunfig --no-compile-autoload-dotenv "$root/src/cli.ts" "$@"; }

[ $# -gt 0 ] || build --outfile "$root/dist/vindu"
for system in "$@"; do
  case "$system" in
    linux-x64) target=bun-linux-x64-baseline ;; # also for processors without AVX2
    linux-arm64 | darwin-arm64) target=bun-$system ;;
    *) echo "unknown system: $system" >&2; exit 2 ;;
  esac
  build --target="$target" --outfile "$root/dist/vindu-$system"
done
