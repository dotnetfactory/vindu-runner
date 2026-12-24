#!/bin/bash
# The personal sources in fresh macOS machines, installed as a customer does it, against a stand-in for the board.
#   bash test/run.sh             both parts, with a signed app. Needs the first two names in macos/build.sh of the runner.
#   bash test/run.sh no-grants   only the first part, with an app signed ad hoc, so without an Apple identity
# 1. Without grants, in a clone of vindu-mac273-clean: every source says permission_needed, and nothing of it is sent.
# 2. With grants, in a clone of vindu-mac273, where a person gave Vindu Personal the four folders in System Settings, and with the
#    made-up stores of test/stores: every number is right, also after an update. macOS ties the grants to the identity that signed the app. Signed with
#    another one, the app gets permission_needed here too, and a person must give them once more in a new base machine.
# Both base machines are only cloned, never started. Their account is admin, with the password admin.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
runner=$(cd "$here/../.." && pwd) # the public repository, or in our own one:
[ ! -d "$runner/runner" ] || runner=$runner/runner
port=8787 # the only one that an app for tests sends to
next=99.0.0

say() { printf '%s  %s\n' "$(date +%T)" "$*"; }
fail() { echo "FAILED: $*" >&2; exit 1; }

[ "$(uname -sm)" = "Darwin arm64" ] || fail "this test needs a Mac with Apple silicon"
command -v bun >/dev/null || fail "bun is not installed"
tart=$(command -v tart || echo ~/bin/tart)
[ -x "$tart" ] || fail "tart is not installed. This test needs it to make a virtual machine."
shipped=$(cd "$runner" && bun -e 'import { MAC_SOURCES_SHIPPED } from "./src/protocol.ts"; console.log(MAC_SOURCES_SHIPPED.join(" "))')
[ -n "$shipped" ] || { say "This version ships none of these sources, so there is no second app to test."; exit 0; }

# Not a pipe: grep -q stops reading early, which would make the pipe fail.
exists() { grep -qx "$1" <<<"$("$tart" list --source local --quiet)"; }
vm=
drop() {
  [ -n "$vm" ] || return 0
  "$tart" stop "$vm" >/dev/null 2>&1 || true
  "$tart" delete "$vm" >/dev/null 2>&1 || true
  rm -f "$work/ssh"
  ! exists "$vm" || { echo "FAILED: $vm could not be deleted" >&2; return 1; }
  vm=
}
work=$(mktemp -d)
cleanup() {
  code=$?
  trap '' INT TERM
  drop || code=1
  rm -rf "$work"
  exit $code
}
trap cleanup EXIT
trap 'exit 143' INT TERM

# wait_for <seconds> <what> <command...>
wait_for() {
  local limit=$1 what=$2 end=$((SECONDS + $1))
  shift 2
  until "$@"; do
    [ $SECONDS -lt $end ] || fail "waited $limit seconds for $what"
    sleep 2
  done
}
# A Mac runs two macOS machines at once and no more.
has_room() {
  local count=0 name
  for name in $("$tart" list --source local --quiet); do
    case $("$tart" get "$name" --format json | tr -d ' \n') in *'"OS":"darwin"'*'"Running":true'* | *'"Running":true'*'"OS":"darwin"'*) count=$((count + 1)) ;; esac
  done
  [ $count -lt 2 ]
}

printf '#!/bin/sh\necho admin\n' >"$work/password" # the login of the public image
chmod 700 "$work/password"
export SSH_ASKPASS=$work/password SSH_ASKPASS_REQUIRE=force
options=(-F /dev/null -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=5
  -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o ControlMaster=auto -o ControlPersist=yes -o "ControlPath=$work/ssh")
admin() { ssh "${options[@]}" "admin@$ip" "$@"; }
signed_in() { admin 'launchctl print gui/$(id -u)/com.apple.Finder' >/dev/null 2>&1; }
# In every part: the ssh service of these machines may read everything, so only what launchd starts shows what a person would get.
vindu() { admin "~/.local/bin/vindu $* 2>&1 </dev/null"; }
told() { admin "cat calls" | grep '"path":"/runner/next"' | tail -n 1 | grep -q "$1"; }
state_of() { admin 'cat ~/.vindu/personal.json' 2>/dev/null | plutil -extract "sources.$1.${2:-state}" raw - 2>/dev/null; }
# read_since <source> <second>: whether it is on and was read since then. Otherwise the program is started once more.
read_since() {
  local at
  at=$(state_of "$1" lastOk) || at=0
  if [ "$(state_of "$1")" = on ] && [ "$at" -ge "$2" ]; then return 0; fi
  admin 'launchctl kickstart gui/$(id -u)/day.vindu.personal' || true
  return 1
}

# machine <base>: a fresh machine with the app from the real installer, paired with the stand-in
machine() {
  exists "$1" || fail "there is no virtual machine $1 to clone"
  wait_for 1800 "room for a macOS machine: two are running" has_room
  say "Making a machine from $1"
  vm=vindu-test-personal-$$
  "$tart" clone "$1" "$vm"
  "$tart" run "$vm" --no-graphics --no-audio --no-clipboard >"$work/tart.log" 2>&1 &
  ip=$("$tart" ip --wait 120 "$vm") || fail "the machine got no address in 120 seconds"
  wait_for 180 "the automatic sign-in" signed_in
  tar -C "$work" --no-xattrs -cf - release vindu-fake | admin 'tar -xf -'
  admin "nohup ./vindu-fake $port calls >/dev/null 2>&1 </dev/null &"
  wait_for 20 "the stand-in" admin "curl -s -o /dev/null http://127.0.0.1:$port/"
  out=$(admin "sh -s -- --from release --server http://127.0.0.1:$port" <"$runner/install.sh" 2>&1) || fail "the installer failed: $out"
  case $out in *"Connected as"*) ;; *) fail "it was not paired: $out" ;; esac
  admin '[ -d /Applications/VinduPersonal.app ]' || fail "the second app is not in Applications"
}

# finish: what must be true at the end of both parts
finish() {
  say "Reading its log"
  local words
  words=$(admin "/usr/bin/log show --last 30m --info --debug --style compact --predicate 'process == \"vindu-personal\" AND subsystem == \"day.vindu.personal\"'" | sed -n 's/.*\[day\.vindu\.personal:run\] //p' | sort -u | tr '\n' ' ')
  case $words in 'failed ' | 'ran ' | 'failed ran ') ;; *) fail "the log holds other words than ran and failed: $words" ;; esac
  words=$(admin "/usr/bin/log show --last 30m --style compact --predicate 'process == \"tccd\" AND eventMessage CONTAINS \"PROMPT\"' | grep day.vindu" || true)
  [ -z "$words" ] || fail "macOS asked for a permission: $words"

  say "Uninstalling"
  out=$(admin 'echo y | ~/.local/bin/vindu uninstall' 2>&1) || fail "uninstall failed: $out"
  case $out in *"Remove them by hand"*) ;; *) fail "it does not say that the folders stay on the list of macOS: $out" ;; esac
  local left
  left=$(admin 'ls /Applications | grep -E "^Vindu(Runner|Personal)"; ls -d ~/.vindu ~/.local/bin/vindu 2>/dev/null; launchctl list | grep day.vindu; true')
  [ -z "$left" ] || fail "uninstall left: $left"
  drop
}

say "Building"
mkdir "$work/release"
case "$#:${1:-}" in
  0:)
    bash "$runner/macos/build.sh" --test "$work/release"
    mkdir -p "$work/copy/runner" "$work/next"
    tar -C "$runner" --exclude node_modules --exclude dist --exclude .build -cf - . | tar -C "$work/copy/runner" -xf -
    [ -d "$runner/runner-personal" ] || tar -C "$here/../.." --exclude .build -cf - runner-personal | tar -C "$work/copy" -xf -
    now=$(plutil -extract version raw "$runner/package.json")
    sed -i '' "s/\"$now\"/\"$next\"/" "$work/copy/runner/package.json" "$work/copy/runner/src/protocol.ts"
    bash "$work/copy/runner/macos/build.sh" --test "$work/next"
    (cd "$work/next" && shasum -a 256 vindu-darwin-arm64.zip >SHA256SUMS)
    ;;
  1:no-grants)
    bash "$runner/macos/build.sh" --ad-hoc "$work"
    ditto -c -k --keepParent "$work/VinduRunner.app" "$work/release/vindu-darwin-arm64.zip"
    ;;
  *) fail "usage: run.sh [no-grants]" ;;
esac
(cd "$work/release" && shasum -a 256 vindu-darwin-arm64.zip >SHA256SUMS)
(cd "$work" && bun build --compile "$runner/scripts/fake-server.ts" --outfile vindu-fake >/dev/null)

machine vindu-mac273-clean
say "Starting the second program with another HOME"
# Whoever starts a program can set HOME. Here it holds the settings of a paired machine, so the program would go on with them.
out=$(admin 'mkdir -p other/.vindu && cp ~/.vindu/config.json ~/.vindu/tokens.json other/.vindu/ && rm -f ~/.vindu/personal.json &&
  HOME=$HOME/other /Applications/VinduPersonal.app/Contents/MacOS/vindu-personal && ls other/.vindu ~/.vindu/personal.json && rm -r other' 2>&1) || fail "it did not use the home folder of the account: $out"
case $out in *personal.json*personal.json*) fail "it wrote into the folder that HOME names" ;; esac

say "Turning the sources on without a grant"
[ -z "$(state_of "${shipped%% *}")" ] || fail "a source was looked at before it was on"
for name in $shipped; do
  out=$(vindu source on "$name") || fail "source on $name failed: $out"
  case $out in *"Files & Folders"*) ;; *) fail "source on $name did not show the steps: $out" ;; esac
  [ "$(state_of "$name")" = permission_needed ] || fail "$name is $(state_of "$name") and not permission_needed"
done
first=${shipped%% *}
vindu content on "$first" >/dev/null
for name in $shipped; do
  content=false
  [ "$name" != "$first" ] || content=true
  wait_for 150 "a report that $name needs a permission" told "\"name\":\"$name\",\"state\":\"permission_needed\",\"content\":$content"
done
! admin 'cat calls' | grep -Eq '"key":"(mail|messages|safari|app_usage)\.' || fail "something of a closed store was sent"
# It lives for a moment only, so several starts are watched.
parent=$(admin 'for i in 1 2 3; do
  launchctl kickstart gui/$(id -u)/day.vindu.personal
  for j in $(seq 600); do p=$(ps -axo ppid=,comm= | awk "/vindu-personal\$/ { print \$1; exit }"); [ -z "$p" ] || { echo "$p"; exit; }; done
done')
[ "$parent" = 1 ] || fail "launchd is not the parent of the second program: ${parent:-it was not seen}"
finish

if [ "${1:-}" = no-grants ]; then
  say "PASSED without grants"
  exit
fi

machine vindu-mac273
say "Turning the sources on with grants and made-up stores"
tar -C "$here" --no-xattrs -cf - stores | admin 'tar -xf -'
admin 'bash -s' <<'FILL'
set -e
day=$(date -v0H -v0M -v0S +%s)
fill() {
  mkdir -p "$(dirname "$2")"
  rm -f "$2" "$2"-*
  { cat "stores/$1.schema.sql"; sed "s/{DAY}/$day/g" "stores/$1.rows.sql"; } | sqlite3 "$2"
}
fill mail "$HOME/Library/Mail/V10/MailData/Envelope Index"
fill messages "$HOME/Library/Messages/chat.db"
fill safari "$HOME/Library/Safari/History.db"
fill app_usage "$HOME/Library/Application Support/Knowledge/knowledgeC.db"
FILL
stores='cd ~/Library && shasum "Mail/V10/MailData/Envelope Index" Messages/chat.db Safari/History.db "Application Support/Knowledge/knowledgeC.db"'
before=$(admin "$stores")
for name in $shipped; do
  vindu source on "$name" >/dev/null || fail "source on $name failed"
  [ "$(state_of "$name")" = on ] || fail "$name is $(state_of "$name"). Do the grants of vindu-mac273 belong to the identity that signed this app?"
done
admin 'cat calls' >"$work/calls"
bun -e '
  const right = { "mail.unread": 3, "mail.received_today": 4, "messages.unread": 2, "messages.received_today": 2, "messages.sent_today": 1, "safari.pages_today": 3, "app_usage.minutes_today": 9 };
  const [file, ...shipped] = process.argv.slice(1);
  const pushes = (await Bun.file(file).text()).trim().split("\n").map((line) => JSON.parse(line)).filter((call) => call.path === "/push").map((call) => call.body);
  const sent = Object.fromEntries(pushes.flatMap((body) => body.points ?? []).map((point) => [point.key, point.value]));
  const wrong = Object.entries(right).filter(([key, value]) => shipped.includes(key.split(".")[0]) && sent[key] !== value).map(([key]) => key);
  const text = pushes.flatMap((body) => body.snapshots ?? []).filter((doc) => shipped.includes(doc.key.split(".")[0]));
  if (wrong.length || text.length) throw new Error(`wrong or missing: ${wrong.join(", ")}. Texts without "content on": ${text.length}`);
' "$work/calls" $shipped || fail "the numbers are not right"

say "Installing version $next over it"
tar -C "$work" --no-xattrs -cf - next | admin 'tar -xf -'
out=$(admin 'sh -s -- --from next' <"$runner/install.sh" 2>&1) || fail "the update failed: $out"
[ "$(admin 'plutil -extract CFBundleVersion raw /Applications/VinduPersonal.app/Contents/Info.plist')" = $next ] || fail "the second app is still the old one"
updated=$(admin 'date +%s')
for name in $shipped; do wait_for 60 "a read of $name after the update. Did the folders stay allowed?" read_since "$name" "$updated"; done
[ "$(admin "$stores")" = "$before" ] || fail "a store was changed"
finish
say "PASSED"
