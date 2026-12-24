#!/bin/bash
# Builds the Mac app, VinduRunner.app, for Apple silicon.
#
#   bash macos/build.sh                     dist/vindu-darwin-arm64.zip: signed, checked by Apple, stapled. Publishes nothing.
#   bash macos/build.sh --ad-hoc <folder>   <folder>/VinduRunner.app for tests, without an Apple identity. Never for a customer.
#   bash macos/build.sh --test <folder>     <folder>/vindu-darwin-arm64.zip for tests: signed, but not checked by Apple. Never for a customer.
# The second app sends only to https://www.vindu.day. In the last two forms it sends only to http://127.0.0.1:8787, where a test puts
# its stand-in. Whoever has such an app with a real signature gets what it may read, so keep it out of every release.
#
# The first form needs these five, and --test the first two, from the environment or as NAME=value lines in ~/.config/vindu/signing.env.
# That file is read as text, not run: write each value as it is, with or without quotes around it.
#   VINDU_SIGN_IDENTITY   name of the Developer ID Application certificate
#   VINDU_SIGN_HOST       ssh name of the Mac that holds it, with somebody signed in on its screen
#   VINDU_NOTARY_KEY      full path of an App Store Connect API key file on this Mac
#   VINDU_NOTARY_KEY_ID   its id
#   VINDU_NOTARY_ISSUER   its issuer id
#
# macOS ties the permissions a person gives to the identifier and the signing identity, so neither may change later:
#   day.vindu.runner      this app
#   day.vindu.personal    the second app, from runner-personal. This one carries it, and after-install.sh puts it beside this one.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
second=$root/runner-personal
[ -d "$second" ] || second=$root/../runner-personal # in the public repository it is inside this folder, in our own one beside it
fail() { echo "$1" >&2; exit 1; }

[ "$(uname -sm)" = "Darwin arm64" ] || fail "The Mac app is built on a Mac with Apple silicon."
case "$#:${1:-}" in
  0:) ;;
  2:--ad-hoc | 2:--test) mkdir -p "$2"; out=$(cd "$2" && pwd) ;;
  *) fail "usage: build.sh [--ad-hoc <folder> | --test <folder>]" ;;
esac

if [ "${1:-}" != --ad-hoc ]; then
  settings=$HOME/.config/vindu/signing.env
  missing=
  for name in VINDU_SIGN_IDENTITY VINDU_SIGN_HOST $([ -n "${out:-}" ] || echo VINDU_NOTARY_KEY VINDU_NOTARY_KEY_ID VINDU_NOTARY_ISSUER); do
    [ -n "${!name:-}" ] || [ ! -f "$settings" ] || printf -v "$name" %s "$(sed -n "/^$name=/{s///;s/^\(['\"]\)\(.*\)\1\$/\2/;p;}" "$settings" | tail -n 1)"
    [ -n "${!name:-}" ] || missing="$missing $name"
  done
  [ -z "$missing" ] || fail "Not set:$missing. Put them in the environment or in ~/.config/vindu/signing.env."
  zip=${out:-$root/dist}/vindu-darwin-arm64.zip
  rm -f "$zip" # an old one must not pass for the result of a run that fails
fi

work=$(mktemp -d)
far=
clean_up() {
  rm -rf "$work"
  [ -z "$far" ] || ssh -o BatchMode=yes "$VINDU_SIGN_HOST" "rm -rf '$far'"
}
trap clean_up EXIT
cd "$work"
app=VinduRunner.app

# --- Build ---
bash "$root/scripts/build.sh" darwin-arm64
version=$(plutil -extract version raw "$root/package.json")
mkdir -p $app/Contents/MacOS $app/Contents/Resources $app/Contents/Library/LaunchAgents
mv "$root/dist/vindu-darwin-arm64" $app/Contents/MacOS/vindu
install -m 755 "$root/macos/after-install.sh" $app/Contents/Resources/
install -m 644 "$root/macos/day.vindu.runner.plist" $app/Contents/Library/LaunchAgents/
install -m 644 "$root/macos/Info.plist" $app/Contents/
plutil -insert CFBundleShortVersionString -string "$version" $app/Contents/Info.plist
plutil -insert CFBundleVersion -string "$version" $app/Contents/Info.plist
cp "$root/macos/app.entitlements" .

personal=$app/Contents/Helpers/VinduPersonal.app
sources=$(cd "$root" && bun -e 'import { MAC_SOURCES_SHIPPED } from "./src/protocol.ts"; console.log(JSON.stringify(MAC_SOURCES_SHIPPED))')
if [ "$sources" != '[]' ]; then
  mkdir -p $personal/Contents/MacOS $personal/Contents/Library/LaunchAgents
  for name in vindu-personal login-item; do
    swiftc -O -swift-version 6 ${out:+-D TEST_BOARD} -target arm64-apple-macos13.0 -o $personal/Contents/MacOS/$name "$second"/Sources/$name/*.swift -lsqlite3
  done
  install -m 644 "$second/macos/day.vindu.personal.plist" $personal/Contents/Library/LaunchAgents/
  install -m 644 "$second/macos/Info.plist" $personal/Contents/
  plutil -insert CFBundleShortVersionString -string "$version" $personal/Contents/Info.plist
  plutil -insert CFBundleVersion -string "$version" $personal/Contents/Info.plist
  plutil -insert VinduSources -json "$sources" $personal/Contents/Info.plist
fi

# --- Sign ---
# sign <identity> [option...]: from the inside out, because a signature covers what is inside. Only this app gets the entitlement.
sign() {
  if [ -d $personal ]; then
    codesign -f -s "$1" --options runtime "${@:2}" -i day.vindu.personal.login-item $personal/Contents/MacOS/login-item
    codesign -f -s "$1" --options runtime "${@:2}" $personal
  fi
  codesign -f -s "$1" --options runtime "${@:2}" --entitlements app.entitlements $app
}

check_entitlements() {
  local found
  found=$(codesign -d --entitlements - --xml $app 2> /dev/null | plutil -convert json -o - -) || true
  [ "$found" = '{"com.apple.security.cs.allow-jit":true}' ] || fail "The signed app must have allow-jit as its only entitlement. It has: $found"
  [ -d $personal ] || return 0
  found=$(codesign -d --entitlements - --xml $personal 2> /dev/null)
  [ -z "$found" ] || fail "VinduPersonal must have no entitlement. It has: $found"
}

if [ "${1:-}" = --ad-hoc ]; then
  sign - 2> /dev/null
  check_entitlements
  rm -rf "${out:?}/$app"
  mv $app "$out/"
  exit
fi

# Without extended attributes: unzip makes a file "._name" of each, and one such file breaks the signature.
pack() { ditto -c -k --norsrc --noextattr --keepParent $app "$zip"; }

# macOS gives the key only to the session of the person at the screen, not to an ssh session. So the work is one launchd job there.
sign_far_away() {
  local host=(-o BatchMode=yes "$VINDU_SIGN_HOST") label=day.vindu.sign.$$
  far=$(ssh "${host[@]}" mktemp -d)
  [[ $far == /* && $far != *[\'\"\ ]* ]] || { far=; fail "$VINDU_SIGN_HOST gave no temporary folder."; }
  ditto -c -k --keepParent $app app.zip
  cat > sign.sh << JOB
cd $far
app=$app personal=$personal
$(declare -f sign)
(
  set -e
  ditto -x -k app.zip .
  sign $(printf %q "$VINDU_SIGN_IDENTITY") --timestamp
  ditto -c -k --keepParent $app signed.zip
) > said 2>&1
echo \$? > code.part
mv code.part code
JOB
  plutil -create xml1 job.plist
  plutil -insert Label -string $label job.plist
  plutil -insert ProgramArguments -json "[\"/bin/bash\", \"$far/sign.sh\"]" job.plist
  plutil -insert RunAtLoad -bool true job.plist
  scp -q -o BatchMode=yes app.zip app.entitlements sign.sh job.plist "$VINDU_SIGN_HOST:$far/"
  ssh "${host[@]}" "job=gui/\$(id -u); cd $far && launchctl bootstrap \$job $far/job.plist || exit 1
for i in \$(seq 120); do [ -f code ] && break; sleep 1; done
launchctl bootout \$job/$label 2> /dev/null
cat said; [ -f code ] || echo 'Not signed after 2 minutes. Is a question open on that screen?'; [ \"\$(cat code)\" = 0 ]" || fail "The app was not signed."
  scp -q -o BatchMode=yes "$VINDU_SIGN_HOST:$far/signed.zip" .
  rm -rf $app
  ditto -x -k signed.zip .
}
sign_far_away
check_entitlements
if [ -n "${out:-}" ]; then
  pack
  exit
fi

# --- Apple's check ---
key=(--key "$VINDU_NOTARY_KEY" --key-id "$VINDU_NOTARY_KEY_ID" --issuer "$VINDU_NOTARY_ISSUER")
ditto -c -k --keepParent $app notary.zip
echo "Waiting for Apple."
xcrun notarytool submit notary.zip "${key[@]}" --wait --timeout 30m --output-format json > answer || true
if [ "$(plutil -extract status raw answer 2> /dev/null)" != Accepted ]; then
  cat answer >&2
  if id=$(plutil -extract id raw answer 2> /dev/null); then xcrun notarytool log "$id" "${key[@]}" >&2 || true; fi
  fail "Apple did not accept the app."
fi
xcrun stapler staple $app
codesign --verify --strict $app
spctl --assess --type execute $app
pack
echo "Built $zip, version $version."
