#!/bin/sh
# install.sh runs this from inside the app, after it put the app in place. A second run is harmless. It does not pair.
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

before=$("$program" service status)
"$program" service on > /dev/null
# After an update the old program still runs, and turning the agent on again does not change that.
[ "$before" != enabled ] || launchctl kickstart -k "gui/$(id -u)/day.vindu.runner"

case ":$PATH:" in
  *":$bin:"*) ;;
  *)
    case "${SHELL:-}" in */bash) profile='~/.bash_profile' ;; *) profile='~/.zshrc' ;; esac
    echo "
To type vindu without its folder, add this line to $profile and open a new terminal:

    export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac
