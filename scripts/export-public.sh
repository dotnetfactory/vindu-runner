#!/bin/bash
# Writes the public copy of the runner: the committed files on scripts/public-files.txt, without history. Publishes nothing.
#   bash scripts/export-public.sh <empty folder> [<releases address>]
# The line "releases=" below gives the public name to install.sh and README.md. Tests give another address. SKILL.md and what
# reads it name the public repository themselves. Works only in vindu's own repository, where this folder is runner/.
#
# It stops, and writes nothing, on a file that is not on the list and on anything private in the text. What is private to us
# must not stand in this file, which is public itself. It comes from two files of the person who runs it:
#   ~/.config/vindu/private-names.txt   one name per line: hosts, house names, people. A line with # is a comment.
#   ~/.config/vindu/signing.env         the signing settings of macos/build.sh, also from the environment. The name of the
#                                       certificate must be there.
#
# Each release is one new commit in the public repository. In a clone of it, also in an empty one:
#   git --work-tree=<folder> add -A -f . && git commit -m "vindu <version>" && git reset --hard && git clean -df
# Then `git rev-parse HEAD^{tree}` is the "public tree" that this script printed.
# Only the page for AI programs, SKILL.md, changes between two releases: scripts/write-skill.ts says how.
set -euo pipefail
export LC_ALL=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
names=$HOME/.config/vindu/private-names.txt
signing=$HOME/.config/vindu/signing.env
releases=${2-https://github.com/dotnetfactory/vindu-runner/releases}
mark='@VINDU_RELEASES''@'
fail() { echo "$*" >&2; exit 1; }

[ $# = 1 ] || [ $# = 2 ] || fail "usage: export-public.sh <empty folder> [<releases address>]"
[[ $releases =~ ^https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+/releases$ ]] || fail "The releases address must look like https://github.com/<owner>/<name>/releases."
grep -qsv -e '^#' -e '^[[:space:]]*$' "$names" || fail "There is no name in $names. Write into it, one per line, the names that must never be public: hosts, house names, people."
case $1 in /*) out=$1 ;; *) out=$PWD/$1 ;; esac
[ ! -e "$out" ] || [ -z "$(ls -A "$out")" ] || fail "$out is not empty."

cd "$(dirname "$0")/.."
[ "$(git rev-parse --show-prefix)" = runner/ ] || fail "This works only in vindu's own repository, not in the public copy."
cd ..
commit=$(git rev-parse HEAD)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# --- No personal source that nobody has tried ---
# A person tries them with real accounts first. The answer is a line in our own repository, such as "mac sources: mail,safari".
line=$(git show "$commit:runner/src/protocol.ts" | grep '^export const MAC_SOURCES_SHIPPED\b.* = \[.*\];$') || fail "MAC_SOURCES_SHIPPED in runner/src/protocol.ts could not be read."
shipped=$(sed 's/.* = \[//;s/\];$//;s/[" ]//g' <<< "$line")
tried=$(git show "$commit:tests/m4/scope.txt" 2> /dev/null | sed -n 's/^mac sources: //p') || true
[ -z "$shipped" ] || [ "$shipped" = "$tried" ] || fail "MAC_SOURCES_SHIPPED in runner/src/protocol.ts holds $shipped, but tests/m4/scope.txt has no line \"mac sources: $shipped\", so nobody has tried them with real accounts. For a release before that, make the list empty, and take these sources and Vindu Personal out of runner/README.md."

# --- Only what is on the list ---
git show "$commit:runner/scripts/public-files.txt" | sed '/^#/d;/^$/d' | sort -u > "$work/list"
git ls-tree -r "$commit" -- runner runner-personal > "$work/tree"
links=$(sed '/^100/d' "$work/tree")
[ -z "$links" ] || fail "Only plain files can be public, no links: $links"
cut -f 2 "$work/tree" | sort > "$work/there"
new=$(comm -13 "$work/list" "$work/there")
[ -z "$new" ] || fail "Not on runner/scripts/public-files.txt. Add each file that may be public, and move the others out of the folder:
$new"
gone=$(comm -23 "$work/list" "$work/there")
[ -z "$gone" ] || fail "On runner/scripts/public-files.txt, but not a file of the runner:
$gone"

GIT_INDEX_FILE=$work/index git read-tree "$commit"
GIT_INDEX_FILE=$work/index git checkout-index --prefix="$work/all/" --stdin < "$work/list"
# runner/ becomes the top of the public repository, and what is beside it goes into it.
copy=$work/all/runner
for other in "$work"/all/*; do [ "$other" = "$copy" ] || mv "$other" "$copy/"; done
for file in install.sh README.md; do
  grep -q "$mark" "$copy/$file" || fail "runner/$file has no $mark, the place for the releases address."
  sed "s|$mark|$releases|g" "$copy/$file" > "$work/filled"
  cat "$work/filled" > "$copy/$file" # keeps the rights of the file
done

# --- Nothing private ---
cd "$copy"
# report <what> <grep option...>: notes the place of each match, never the match. $allowed is what may stand there.
allowed=
report() {
  local what=$1
  shift
  grep -rnoai "$@" . > "$work/matches" || [ $? = 1 ] || fail "The search for $what failed."
  [ -z "$allowed" ] || { grep -viE ":($allowed)$" "$work/matches" > "$work/rest" || true; mv "$work/rest" "$work/matches"; }
  sed -E "s|^\./([^:]*:[0-9]+):.*|\1: $what|" "$work/matches" | sort -u >> "$work/found"
}
start='(^|[^A-Za-z0-9_])'
report "a secret" -E -e "$start([rsp]k|[rsp]k_live|[rsp]k_test|whsec|gh[opsur]|github_pat|dop_v1|vd[dkstp])_[a-z0-9_-]{20,}" \
  -e "$start(sk|gocspx)-[a-z0-9_-]{20,}" -e "${start}akia[a-z0-9]{16}" -e "${start}aiza[a-z0-9_-]{35}" -e "${start}xox[abeprs]-[a-z0-9-]{10,}" \
  -e 'eyj[a-z0-9_-]{10,}\.eyj' -e '-----BEGIN [a-z ]*PRIVATE KEY' -e 'postgres(ql)?://[^ @/]+:[^ @/]+@'
report "an internal host name" -E -e '[a-z0-9-]+\.(ts\.net|internal|lan|local)([^a-z0-9]|$)'
report "a private document" -E -e '(docs|drive)\.google\.com' -e 'linear\.app' -e 'notion\.(so|site)' -e 'claude\.ai' -e 'slack\.com' -e 'docs/[v]ault' \
  -e "$start(T-[0-9]{3}|ELI-[0-9]+|(GATE|INFRA|VERIFY)-[a-z]+)"
report "a placeholder" -E -e '@[A-Z]+_[A-Z_]+@' -e "${start}(T[O]DO|F[I]XME)" -e 'lorem [i]psum'
allowed=/home/tester report "a private path" -E -e '/(Users|home)/[a-z0-9._-]+'
allowed='support@vindu\.day|[^@]*@example\.(com|org|net)' report "an email address" -E -e '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'

unquote="s/^\(['\"]\)\(.*\)\1[[:space:]]*\$/\2/"
{
  # An echo behind each file, because it may lack its last line end.
  { cat "$names"; echo; } | sed '/^#/d'
  # Read as text, as in macos/build.sh. Also what that script does not take: "export" in front, and a comment behind.
  [ ! -f "$signing" ] || { cat "$signing"; echo; } | sed -n "/^[[:space:]]*\(export[[:space:]]*\)*VINDU_[A-Z_]*=/{s///;$unquote;p;s/[[:space:]]#.*//;$unquote;p;}"
  for name in VINDU_SIGN_IDENTITY VINDU_SIGN_HOST VINDU_NOTARY_KEY VINDU_NOTARY_KEY_ID VINDU_NOTARY_ISSUER; do echo "${!name:-}"; done
} | sed 's/^[[:space:]]*//;s/[[:space:]]*$//;/^$/d' > "$work/names"
# The certificate reads "Developer ID Application: <holder> (<team>)". Each part counts by itself too.
sed -nE 's/^Developer ID Application: (.*[^ ]) +\(([^()]+)\)$/\1\
\2/p' "$work/names" > "$work/parts"
[ -s "$work/parts" ] || fail "Without the name of the certificate nobody can look for its holder and team. Set VINDU_SIGN_IDENTITY, in the environment or in $signing, to its full name: Developer ID Application: <holder> (<team>)."
sort -u "$work/names" "$work/parts" > "$work/private"
report "a private name" -E -e 'Developer ID [a-z]+: .+ \([a-z0-9]{10}\)' # also a certificate that is not in the settings
report "a private name" -wF -f "$work/private"

[ ! -s "$work/found" ] || fail "Nothing was written, because the public copy would hold this:
$(cat "$work/found")"

# --- Write it ---
mkdir -p "$out"
cp -Rp . "$out"
cd "$out"
git init -q --bare "$work/hash"
git --git-dir="$work/hash" --work-tree=. add -A -f .
echo "Wrote $(wc -l < "$work/list" | tr -d ' ') files from commit $commit. Read the whole list before you publish it."
echo "public tree: $(git --git-dir="$work/hash" write-tree)"
