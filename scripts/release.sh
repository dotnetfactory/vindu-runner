#!/bin/bash
# Builds a release of the runner: five files in dist/release.
#   bash scripts/release.sh <version>           builds them, and changes nothing outside dist
#   bash scripts/release.sh <version> --draft   builds nothing. Uploads the files that the first call made from this commit, and
#                                               check-release.sh passed, as a draft, which only the owner of the repository
#                                               sees. A person looks at it and publishes it. This script never does.
# Run it in a clean clone of the public repository, so a release is made of the files that everybody can read.
# The first call needs a Mac with Apple silicon and the signing settings that macos/build.sh names. The draft needs gh, signed in.
set -euo pipefail
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }

[ $# = 1 ] || { [ $# = 2 ] && [ "$2" = --draft ]; } || fail "usage: release.sh <version> [--draft]"
version=$(sed -n 's/^export const RUNNER_VERSION = "\(.*\)";$/\1/p' src/protocol.ts)
[ "$1" = "$version" ] || fail "RUNNER_VERSION in src/protocol.ts is $version, not $1."
address=$(sed -n "s|^ *releases='\(https://github.com/.*/releases\)'$|\1|p" install.sh)
[ -n "$address" ] || fail "install.sh has no release address. Run this in a clone of the public repository, which export-public.sh fills."
[ -z "$(git status --porcelain)" ] || fail "There are changes that are not committed."
tag=v$version
tags=$(git ls-remote --tags origin "refs/tags/$tag") || fail "The public repository did not answer, so nobody knows whether $tag exists."
[ -z "$tags" ] && [ -z "$(git tag --list "$tag")" ] || fail "$tag exists. The files of a published version never change, so raise RUNNER_VERSION."

out=dist/release
built=dist/release.commit # the commit that the files are made of
sums() { (cd "$out" && shasum -a 256 install.sh vindu-*); }
if [ $# = 1 ]; then
  rm -rf "$out"
  bash macos/build.sh # first, because it stops when a signing setting is missing
  bash scripts/build.sh linux-x64 linux-arm64
  mkdir -p "$out"
  mv dist/vindu-darwin-arm64.zip dist/vindu-linux-x64 dist/vindu-linux-arm64 "$out/"
  cp install.sh "$out/"
  sums > "$out/SHA256SUMS"
  git rev-parse HEAD > "$built"
  echo "Version $version is in $PWD/$out. Next: bash scripts/check-release.sh $out $version"
  exit
fi

again="Run release.sh $version without --draft, then check-release.sh."
[ "$(ls -A "$out" 2> /dev/null | LC_ALL=C sort | xargs)" = "SHA256SUMS install.sh vindu-darwin-arm64.zip vindu-linux-arm64 vindu-linux-x64" ] || fail "$out does not hold exactly the five files of a release. $again"
[ "$(sums)" = "$(cat "$out/SHA256SUMS")" ] || fail "The files in $out are not those that SHA256SUMS names. $again"
[ "$(cat "$built")" = "$(git rev-parse HEAD)" ] || fail "The files in $out were made from another commit. $again"
repo=${address#https://github.com/}
gh release create "$tag" --draft --repo "${repo%/releases}" --target "$(git rev-parse HEAD)" --title "vindu $version" \
  --notes "To install or update: see the README. SHA256SUMS holds the checksums." "$out"/*
echo "The draft is made. Nothing is public until a person publishes it."
