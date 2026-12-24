#!/bin/bash
# Checks a release of the runner as a customer gets it, without a sign-in. A release counts only after this passed.
#   bash scripts/check-release.sh <releases address or folder> <version>
# The address looks like https://github.com/<owner>/<name>/releases. A folder holds the five files, such as those of a draft.
# Needs a Mac with Apple silicon, and Docker for the two Linux programs.
set -euo pipefail
export LC_ALL=C
files="install.sh vindu-darwin-arm64.zip vindu-linux-arm64 vindu-linux-x64"
fail() { echo "$*" >&2; exit 1; }

[ $# = 2 ] || fail "usage: check-release.sh <releases address or folder> <version>"
[ "$(uname -sm)" = "Darwin arm64" ] || fail "This check needs a Mac with Apple silicon."
missing=
for tool in curl shasum ditto plutil codesign spctl xcrun docker; do command -v $tool > /dev/null || missing="$missing $tool"; done
[ -z "$missing" ] || fail "Not installed, and this check needs it:$missing."
docker info > /dev/null 2>&1 || fail "Docker does not run. This check needs it for the Linux programs."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/release"
tag= # stays empty for a folder

# --- The list of files, then the files ---
# -q: without the settings of this person, which can hold a sign-in.
get() { curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 30 -o "$2" "$1"; }
check_names() {
  local expected lost extra
  expected=$(printf '%s\n' SHA256SUMS $files)
  lost=$(comm -23 <(echo "$expected") <(echo "$1" | sort))
  extra=$(comm -13 <(echo "$expected") <(echo "$1" | sort))
  [ -z "$lost" ] || fail "In the release this is missing: ${lost//$'\n'/, }"
  [ -z "$extra" ] || fail "In the release this does not belong there: ${extra//$'\n'/, }"
}
if [[ $1 =~ ^https://github\.com/([^/]+/[^/]+)/releases$ ]]; then
  get "https://api.github.com/repos/${BASH_REMATCH[1]}/releases/latest" "$work/latest.json" || fail "GitHub shows no published release at $1."
  tag=$(plutil -extract tag_name raw "$work/latest.json")
  [ "$tag" = "v$2" ] || fail "The newest release is $tag, not v$2."
  count=$(plutil -extract assets raw "$work/latest.json")
  check_names "$(for ((i = 0; i < count; i++)); do plutil -extract "assets.$i.name" raw "$work/latest.json"; done)"
  for file in SHA256SUMS $files; do get "$1/latest/download/$file" "$work/release/$file" || fail "$file could not be downloaded."; done
else
  [ -d "$1" ] || fail "$1 is no releases address and no folder."
  check_names "$(ls -A "$1")"
  cp "$1"/* "$work/release/"
fi
cd "$work/release"

# --- Checksums and the installer ---
[ "$(sed 's/^[0-9a-f]\{64\}  //' SHA256SUMS | sort)" = "$(printf '%s\n' $files)" ] || fail "SHA256SUMS must have one line for each of the other four files, and no other line."
for file in $files; do
  actual=$(shasum -a 256 < "$file")
  grep -qxF "${actual%% *}  $file" SHA256SUMS || fail "The checksum of $file is wrong."
done
address=$(sed -n "s|^ *releases='\(https://.*\)'$|\1|p" install.sh)
[ -n "$address" ] || fail "install.sh has no release address."
[ -z "$tag" ] || [ "$address" = "$1" ] || fail "install.sh downloads from $address, not from $1."

# --- The Mac app, before anything in it runs ---
app=$work/app/VinduRunner.app
ditto -x -k vindu-darwin-arm64.zip "$work/app" || fail "The Mac app could not be unpacked."
codesign --verify --strict "$app" || fail "The signature of the Mac app is missing or broken."
spctl --assess --type execute "$app" || fail "macOS does not accept the Mac app."
xcrun stapler validate "$app" || fail "The Mac app has no ticket of Apple's check inside."

# --- Versions ---
# says_version <file> <command...>
says_version() {
  local file=$1 said
  shift
  said=$("$@") || fail "$file does not run."
  [ "$said" = "$version" ] || fail "$file says it is version $said, not $version."
}
version=$2
chmod 755 vindu-linux-*
says_version vindu-darwin-arm64.zip env HOME="$work" "$app/Contents/MacOS/vindu" --version
for processor in arm64 x64; do
  file=vindu-linux-$processor
  says_version "$file" docker run --rm --network none --platform "linux/${processor/x64/amd64}" -v "$PWD/$file:/vindu:ro" ubuntu:24.04 /vindu --version
done

cat SHA256SUMS
echo "The release is complete: version $version, five files, checksums, signature and versions are right."
