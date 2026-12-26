#!/bin/sh
# install.sh runs this from inside the app, after it put the app in place. A second run is harmless. It does not pair.
# Exit 78: vindu is set up, but it runs only after the person did what this script says.
set -eu
app=$(cd "$(dirname "$0")/../.." && pwd)
program=$app/Contents/MacOS/vindu
bin=$HOME/.local/bin

# A script and not a link: the program finds its app by its own path.
mkdir -p "$bin"
part=$bin/.vindu.$$
printf '#!/bin/sh\nexec "%s" "$@"\n' "$program" > "$part"
chmod 755 "$part"
mv -f "$part" "$bin/vindu"

# The second app, for the personal sources, stands beside this one: macOS gives folders to an app by itself, not to a part of one.
second=$(dirname "$app")/VinduPersonal.app
if [ -d "$app/Contents/Helpers/VinduPersonal.app" ]; then
  rm -rf "$second"
  ditto "$app/Contents/Helpers/VinduPersonal.app" "$second"
elif [ -d "$second" ]; then
  "$second/Contents/MacOS/login-item" off || true
  rm -rf "$second"
fi

user=gui/$(id -u)
job=$user/day.vindu.runner
process() { launchctl print "$job" 2>/dev/null | awk '$1 == "pid" { print $3; exit }'; }
old=$(process)
# It says itself what to do when the person has switched the login item off. That is no reason to go back to an older version.
"$program" service on > /dev/null || {
  [ "$("$program" service status)" != "requires approval" ] || exit 78
  exit 1
}
# After an update the old program still runs, and turning the agent on again does not change that.
[ -z "$old" ] || [ "$old" != "$(process)" ] || launchctl kickstart -k "$job"

case ":$PATH:" in
  *":$bin:"*) ;;
  *)
    case "${SHELL:-}" in */bash) profile='~/.bash_profile' ;; *) profile='~/.zshrc' ;; esac
    echo "
To type vindu without its folder, add this line to $profile and open a new terminal:

    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

# macOS says yes to the login item before the program has begun, and also when it cannot start it. Busy Macs need some seconds.
stays() {
  for try in 1 2 3 4 5 6 7 8 9 10; do
    was=$(process)
    sleep 3
    [ -z "$was" ] || [ "$was" != "$(process)" ] || return 0
  done
  return 1
}
# When nobody is signed in at the screen, macOS starts the program at the next sign-in.
lost() { launchctl print "$job" 2>/dev/null | grep -q 'last exit code = 78'; }
if launchctl print "$user" >/dev/null 2>&1 && ! stays; then
  # Seen on macOS 27: it still looked for the app of the version before. Taking the login item away and adding it again cures that.
  if lost && "$program" service off > /dev/null && "$program" service on > /dev/null && stays; then exit 0; fi
  # Seen on macOS 26.6.2: it adds the login item without its app, and only a restart cures that.
  if lost; then
    echo "
macOS could not start vindu. This is a fault of macOS that a restart cures. Restart this Mac: vindu then starts by itself." >&2
    exit 78
  fi
  exit 1
fi
