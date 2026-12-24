#!/bin/bash
# Installs the runner on a fresh Ubuntu 24.04 virtual machine, restarts it with nobody signed in, kills it and removes it.
#   bash test/linux/run.sh
# VINDU_TEST_BASE names another machine or image to clone. It is only cloned, never started. Needs tart, bun and an arm64 Mac.
# VINDU_TEST_RELEASE names a folder with a finished release. Then that one is installed, with its own install.sh.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
base=${VINDU_TEST_BASE:-ghcr.io/cirruslabs/ubuntu:24.04}
vm=vindu-test-linux-$$
port=8787
log=/var/lib/vindu-fake.log

say() { printf '%s  %s\n' "$(date +%T)" "$*"; }
fail() {
  echo "FAILED: $*" >&2
  exit 1
}

tart=$(command -v tart || echo ~/bin/tart)
[ -x "$tart" ] || fail "tart is not installed. This test needs it to make a virtual machine."
command -v bun >/dev/null || fail "bun is not installed."

work=$(mktemp -d)
cleanup() {
  code=$?
  trap '' INT TERM
  if [ $code -ne 0 ] && [ -n "${ip:-}" ]; then admin 'sudo journalctl -q -b --no-pager -n 25 _UID=$(id -u tester); systemctl status --no-pager vindu-fake' >&2 || true; fi
  "$tart" stop "$vm" >/dev/null 2>&1 || true
  "$tart" delete "$vm" >/dev/null 2>&1 || true
  rm -rf "$work"
  ! "$tart" list --source local --quiet | grep -qx "$vm" || { echo "FAILED: $vm could not be deleted" >&2; code=1; }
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

options=(-F /dev/null -i "$work/key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=5)
# admin prepares the machine and looks at it. tester is the normal user, without sudo.
admin() { ssh "${options[@]}" -o BatchMode=yes "admin@$ip" "$@"; }
tester() { ssh "${options[@]}" -o BatchMode=yes "tester@$ip" "$@"; }
has() { case $1 in *"$2"*) ;; *) fail "expected \"$2\" in: $1" ;; esac; }

say "Building"
mkdir "$work/release"
if [ -n "${VINDU_TEST_RELEASE:-}" ]; then
  cp "$VINDU_TEST_RELEASE"/* "$work/release"
else
  bash "$root/scripts/build.sh" linux-x64 linux-arm64 >/dev/null
  cp "$root"/dist/vindu-linux-{x64,arm64} "$root/install.sh" "$work/release"
  (cd "$work/release" && shasum -a 256 vindu-linux-* >SHA256SUMS)
fi
(cd "$work" && bun build --compile --target=bun-linux-arm64 "$root/scripts/fake-server.ts" --outfile "$work/vindu-fake" >/dev/null)

say "Making $vm from $base"
ssh-keygen -q -t ed25519 -N '' -f "$work/key"
"$tart" clone "$base" "$vm"
"$tart" run --no-graphics "$vm" >"$work/tart.log" 2>&1 &
ip=$("$tart" ip --wait 120 "$vm") || fail "the machine got no address in 120 seconds: $(cat "$work/tart.log")"

printf '#!/bin/sh\necho admin\n' >"$work/password" # the login of the public image
chmod 700 "$work/password"
prepare() {
  SSH_ASKPASS=$work/password SSH_ASKPASS_REQUIRE=force ssh "${options[@]}" -o PreferredAuthentications=password "admin@$ip" 'sudo sh -eu' <<EOF
id tester >/dev/null 2>&1 || useradd -m -s /bin/bash -p '*' tester
for user in admin tester; do
  install -d -m 700 -o \$user -g \$user /home/\$user/.ssh
  echo '$(cat "$work/key.pub")' | install -m 600 -o \$user -g \$user /dev/stdin /home/\$user/.ssh/authorized_keys
done
EOF
}
wait_for 120 "the first sign-in" prepare
has "$(admin 'cat /etc/os-release; uname -m')" 'VERSION_ID="24.04"'
! tester 'sudo -n true' 2>/dev/null || fail "tester must be a normal user"

say "Starting the fake server inside the machine"
admin 'sudo install -m 755 /dev/stdin /usr/local/bin/vindu-fake' <"$work/vindu-fake"
admin 'sudo tee /etc/systemd/system/vindu-fake.service >/dev/null && sudo systemctl enable --now --quiet vindu-fake' <<EOF
[Service]
ExecStart=/usr/local/bin/vindu-fake $port $log
Restart=always
[Install]
WantedBy=multi-user.target
EOF
wait_for 20 "the fake server" admin "curl -s -o /dev/null http://127.0.0.1:$port/"
tar -C "$work" --no-xattrs -cf - release | tester 'tar -xf -'
tester 'cp release/install.sh .'

# When the runner opened its last call, in seconds since 1970, or 0.
last_call() { admin "grep '\"path\":\"/runner/next\"' $log | tail -n 1" | sed 's/^{"at":\([0-9]*\),.*/\1/' | grep . || echo 0; }
called_since() { [ "$(last_call)" -ge "$1" ]; }
main_pid() { admin 'pgrep -u tester -xf "/home/tester/.local/bin/vindu run"'; }

say "A program that does not run here is not installed (the x64 file, whose checksum is right)"
out=$(tester 'mkdir fake && printf "#!/bin/sh\n[ \"\$1\" = -m ] && echo x86_64 || echo Linux\n" > fake/uname && chmod +x fake/uname
  cat install.sh | PATH=$HOME/fake:$PATH sh -s -- --from release 2>&1') && fail "the x64 program was installed: $out"
has "$out" "does not run on this system"
[ -z "$(tester 'find .local .config .vindu -type f 2>/dev/null')" ] || fail "something was left behind"

say "Installing as a normal user, through a pipe"
before=$(admin 'date +%s')
out=$(tester "cat install.sh | sh -s -- --from release --server http://127.0.0.1:$port 2>&1") || fail "the installer failed: $out"
has "$out" "K7QM-42XD"
has "$out" "Connected as"
has "$out" "~/.local/bin/vindu pair"
case $out in *sudo*) fail "the installer asked for sudo: $out" ;; esac
[ "$(tester 'loginctl show-user tester -P Linger')" = yes ] || fail "lingering is off"
[ "$(tester 'systemctl --user show vindu -P StartLimitIntervalUSec')" = 0 ] || fail "the number of restarts is limited"
wait_for 30 "the first call after the installation" called_since "$before"

say "Installing again without polkit: the program is new, the pairing stays, and no administrator is needed"
admin 'sudo systemctl mask --now --quiet polkit'
! tester 'loginctl --no-ask-password enable-linger' 2>/dev/null || fail "lingering can be turned on without polkit, so this checks nothing"
pid=$(main_pid)
tokens=$(tester 'sha256sum .vindu/tokens.json .vindu/config.json')
out=$(tester "cat install.sh | sh -s -- --from release 2>&1") || fail "the update failed: $out"
case $out in *K7QM-42XD*) fail "the update asked for a new pairing: $out" ;; esac
case $out in *sudo*) fail "the update asked for sudo: $out" ;; esac
[ "$tokens" = "$(tester 'sha256sum .vindu/tokens.json .vindu/config.json')" ] || fail "the update changed the settings"
[ "$pid" != "$(main_pid)" ] || fail "the old program still runs after the update"

say "Restarting the machine, nobody signs in as tester"
boot=$(admin 'cat /proc/sys/kernel/random/boot_id')
admin 'sudo systemctl reboot' || true
restarted() {
  local now
  now=$(admin 'cat /proc/sys/kernel/random/boot_id' 2>/dev/null) && [ "$now" != "$boot" ]
}
wait_for 120 "the restart" restarted
started=$(admin "sed -n 's/^btime //p' /proc/stat")
wait_for 120 "a call after the restart" called_since "$started"
seconds=$(($(last_call) - started))
[ $seconds -le 120 ] || fail "the first call came $seconds seconds after the start"
[ "$(admin 'loginctl show-user tester -P State')" = lingering ] || fail "tester was signed in"
say "The runner called $seconds seconds after the start"

say "Killing the runner once"
pid=$(main_pid)
killed=$(admin "sudo kill -9 $pid && date +%s")
sleep 1 # so a call in the same second as the kill does not count
wait_for 30 "a call after the kill" called_since $((killed + 1))
[ "$pid" != "$(main_pid)" ] || fail "the runner was not killed"

say "Uninstalling"
out=$(tester 'echo y | .local/bin/vindu uninstall 2>&1') || fail "uninstall failed: $out"
has "$out" "lingering"
left=$(tester 'ls -d .vindu .local/bin/vindu* .config/systemd/user/vindu.service .config/systemd/user/*.wants/vindu.service 2>/dev/null || true')
[ -z "$left" ] || fail "uninstall left: $left"
[ "$(tester 'systemctl --user show vindu -P LoadState')" = not-found ] || fail "systemd still knows the unit"
[ -z "$(main_pid || true)" ] || fail "the runner still runs"

say "PASSED"
