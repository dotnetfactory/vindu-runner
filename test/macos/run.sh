#!/bin/bash
# The Mac app: first the tests without a virtual machine, then a fresh macOS 27.3 machine that installs it, restarts and updates it.
#   bash test/macos/run.sh           everything. Signs two builds and sends them to Apple, so it needs the names in macos/build.sh.
#   bash test/macos/run.sh bundle    only the tests without a machine and without Apple
# VINDU_TEST_BASE names another machine to clone. It is only cloned, never started. Its account is admin, with the password admin.
# The machine must allow apps from known developers, or spctl refuses every app. No command changes that. To make vindu-mac273-devid:
# clone vindu-mac273-clean, start the clone, choose "App Store & Known Developers" in System Settings, Privacy & Security, and shut it down.
# The last screen is in dist/macos-test.png. Look at it: no question and no "Data Access Blocked" may be there.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
base=${VINDU_TEST_BASE:-vindu-mac273-devid}
vm=vindu-test-mac-$$
port=8787
next=99.0.0

say() { printf '%s  %s\n' "$(date +%T)" "$*"; }
fail() {
  echo "FAILED: $*" >&2
  exit 1
}

[ "$(uname -sm)" = "Darwin arm64" ] || fail "this test needs a Mac with Apple silicon"
command -v bun >/dev/null || fail "bun is not installed"
cd "$root"
bun test test/macos
[ "${1:-}" != bundle ] || exit 0

tart=$(command -v tart || echo ~/bin/tart)
[ -x "$tart" ] || fail "tart is not installed. This test needs it to make a virtual machine."
command -v uvx >/dev/null || fail "uvx is not installed. This test needs it to take a picture of the machine's screen."
# Not a pipe: grep -q stops reading early, which would make the pipe fail.
exists() { grep -qx "$1" <<<"$("$tart" list --source local --quiet)"; }
exists "$base" || fail "there is no virtual machine $base to clone. The top of this file says how to make it."

work=$(mktemp -d)
cleanup() {
  code=$?
  trap '' INT TERM
  "$tart" stop "$vm" >/dev/null 2>&1 || true
  "$tart" delete "$vm" >/dev/null 2>&1 || true
  rm -rf "$work"
  ! exists "$vm" || { echo "FAILED: $vm could not be deleted" >&2; code=1; }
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

say "Building and signing two versions"
# build_release <runner folder> <folder for the release files>
build_release() {
  mkdir "$2"
  bash "$1/macos/build.sh"
  cp "$1/dist/vindu-darwin-arm64.zip" "$2/"
  (cd "$2" && shasum -a 256 vindu-darwin-arm64.zip >SHA256SUMS)
}
build_release "$root" "$work/first"
mkdir "$work/runner"
tar --exclude node_modules --exclude dist -cf - . | tar -C "$work/runner" -xf -
[ -d runner-personal ] || tar --exclude .build -C .. -cf - runner-personal | tar -C "$work" -xf -
now=$(plutil -extract version raw package.json)
sed -i '' "s/\"$now\"/\"$next\"/" "$work/runner/package.json" "$work/runner/src/protocol.ts"
build_release "$work/runner" "$work/second"
(cd "$work" && bun build --compile "$root/scripts/fake-server.ts" --outfile "$work/vindu-fake" >/dev/null)

# A Mac runs two macOS machines at once and no more.
has_room() {
  local count=0 name
  for name in $("$tart" list --source local --quiet); do
    case $("$tart" get "$name" --format json | tr -d ' \n') in *'"OS":"darwin"'*) ;; *) continue ;; esac
    [ "$("$tart" get "$name" --format json | plutil -extract Running raw -)" != true ] || count=$((count + 1))
  done
  [ $count -lt 2 ]
}
wait_for 1800 "room for a macOS machine: two are running" has_room

say "Making $vm from $base"
printf '#!/bin/sh\necho admin\n' >"$work/password" # the login of the public image
chmod 700 "$work/password"
export SSH_ASKPASS=$work/password SSH_ASKPASS_REQUIRE=force
options=(-F /dev/null -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=5
  -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive -o ControlMaster=auto -o ControlPersist=yes -o "ControlPath=$work/ssh")
admin() { ssh "${options[@]}" "admin@$ip" "$@"; }
signed_in() { admin 'launchctl print gui/$(id -u)/com.apple.Finder' >/dev/null 2>&1; }


"$tart" clone "$base" "$vm"
start() {
  "$tart" run "$vm" --no-graphics --no-audio --no-clipboard --vnc-experimental >"$work/tart.log" 2>&1 &
  machine=$!
  ip=$("$tart" ip --wait 120 "$vm") || fail "the machine got no address in 120 seconds"
  wait_for 180 "the automatic sign-in" signed_in
  admin 'cat >vindu-fake && chmod 755 vindu-fake && rm -f calls' <"$work/vindu-fake"
  admin "nohup ./vindu-fake $port calls >/dev/null 2>&1 </dev/null &"
  wait_for 20 "the fake server" admin "curl -s -o /dev/null http://127.0.0.1:$port/"
}
stopped() { ! kill -0 $machine 2>/dev/null; }
# called <version>: whether a runner of this version has opened a call since the last start
called() { admin "grep '\"path\":\"/runner/next\"' calls | grep -q '\"runnerVersion\":\"$1\"'"; }
install() { # <folder with the release files> [option...]
  tar -C "$work" --no-xattrs -cf - "$1" | admin 'tar -xf -'
  admin 'sh -s -- --from' "$@" <"$root/install.sh" 2>&1
}

start
! admin 'spctl --status --verbose' | grep -x 'developer id disabled' >/dev/null || fail "$base allows only apps from the App Store, so spctl cannot be tested. The top of this file says how to change it."
say "Installing and pairing"
out=$(install first --server "http://127.0.0.1:$port") || fail "the installer failed: $out"
case $out in *"Connected as"*) ;; *) fail "it was not paired: $out" ;; esac
wait_for 30 "the first call" called "$now"
admin 'codesign --verify --strict --check-notarization -R=notarized /Applications/VinduRunner.app' || fail "macOS does not see that Apple checked the installed app"
admin 'spctl --assess --type execute /Applications/VinduRunner.app' || fail "macOS does not accept the installed app"
admin '! ls ~/Library/LaunchAgents 2>/dev/null | grep vindu' || fail "something was written to ~/Library/LaunchAgents"

# Shut down and started again: a restart from inside, with a screen connected, crashed tart.
say "Restarting the machine"
# macOS writes a new login item to its disk some seconds later. Shut down before that, it forgets it.
wait_for 120 "macOS to save the login item" admin "echo admin | sudo -S -p '' grep -qr day.vindu.runner /var/db/com.apple.backgroundtaskmanagement"
admin "echo admin | sudo -S -p '' shutdown -h now" >/dev/null || true
wait_for 120 "the shutdown" stopped
start
wait_for 180 "a call after the restart" called "$now"

say "Installing version $next over it"
out=$(install second) || fail "the update failed: $out"
wait_for 30 "a call of the new version" called "$next"
! admin "grep -q '\"path\":\"/pair\"' calls" || fail "the update paired again"
[ "$(admin 'pgrep -xf "vindu run" | wc -l' | tr -d ' ')" = 1 ] || fail "not exactly one runner runs"

say "Looking for questions of macOS"
screen=$(grep -Eo 'vnc://[^ ]*[0-9]' "$work/tart.log" | head -n 1 | sed -E 's|vnc://:?([^@]*)@([0-9.]+):([0-9]+)|\1 \2::\3|')
rm -f dist/macos-test.png
uvx --from vncdotool==2.0.0 vncdo -t 60 -p "${screen% *}" -s "${screen#* }" capture "$root/dist/macos-test.png" || fail "no picture of the screen"
# The whole path: in zsh, the login shell there, log alone is another command.
logged=$(admin "/usr/bin/log show --last 30m --style compact --predicate 'process == \"tccd\" AND eventMessage CONTAINS \"PROMPT\"'" 2>&1) || fail "the log of macOS could not be read: $logged"
[[ $logged == Timestamp* ]] || fail "this is not the log of macOS: $logged"
! asked=$(grep day.vindu <<<"$logged") || fail "macOS asked for a permission, see dist/macos-test.png: $asked"

say "Uninstalling"
# First a second copy in another folder: it refuses, and the installed one goes on with its settings
before=$(admin 'pgrep -xf "vindu run"')
kept='find ~/.vindu ! -path "*/log*" ! -name run.json -type f -exec shasum {} + | sort; ls ~/.local/bin/vindu'
settings=$(admin "$kept")
! out=$(admin 'mkdir other && ditto /Applications/VinduRunner.app other/VinduRunner.app && echo y | other/VinduRunner.app/Contents/MacOS/vindu uninstall' 2>&1) || fail "the second copy did not refuse: $out"
[[ $out == *"Another copy of vindu is installed"*"/Applications/VinduRunner.app/"* ]] || fail "the second copy did not say why: $out"
[ "$(admin 'pgrep -xf "vindu run"; ~/.local/bin/vindu service status')" = "$before"$'\n'enabled ] || fail "it ended the installed one: $out"
[ "$(admin "$kept")" = "$settings" ] || fail "it changed the settings of the installed one: $out"
out=$(admin 'echo y | ~/.local/bin/vindu uninstall' 2>&1) || fail "uninstall failed: $out"
left=$(admin 'ls /Applications | grep Vindu; ls -d ~/.vindu ~/.local/bin/vindu 2>/dev/null; launchctl list | grep day.vindu; true')
[ -z "$left" ] || fail "uninstall left: $left"

say "PASSED. Now look at $root/dist/macos-test.png"
