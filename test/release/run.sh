#!/bin/bash
# The release tools: the public copy, a release from it, the check of a release, and the installation from it.
#   bash test/release/run.sh
# Works only in vindu's own repository. A bare repository in a temporary folder takes the place of GitHub, and nothing is
# published. Needs what test/linux/run.sh and scripts/check-release.sh need. Takes about five minutes.
# When ~/.config/vindu/signing.env is there, the app is really signed and sent to Apple. Otherwise stand-ins speak for Apple.
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "FAILED: $*" >&2; exit 1; }
[ "$(uname -sm)" = "Darwin arm64" ] || fail "this test needs a Mac with Apple silicon"
for tool in bun git docker codesign; do command -v $tool > /dev/null || fail "$tool is not installed"; done
[ "$(git rev-parse --show-prefix)" = runner/ ] || fail "this test works only in vindu's own repository"

export VINDU_TEST_WORK
VINDU_TEST_WORK=$(mktemp -d)
trap 'rm -rf "$VINDU_TEST_WORK"' EXIT
trap 'exit 143' INT TERM
bun test ./test/release/export.ts
bun test ./test/release/release.ts
VINDU_TEST_RELEASE=$VINDU_TEST_WORK/release bash test/linux/run.sh
echo "PASSED: the release tools"
