#!/bin/sh
# Installs or updates the vindu runner for the account that runs it, and connects the machine to a board.
#   curl -fsSL <releases address>/latest/download/install.sh | sh
# It never runs sudo. For tests:
#   --from <folder>      take the release files from a folder
#   --server <address>   passed on to "vindu pair"
#   --apps <folder>      instead of /Applications

# One block that runs only when its last character is there, so half a download does nothing.
{
main() {
  set -eu
  releases='https://github.com/dotnetfactory/vindu-runner/releases'
  from='' server='' apps=/Applications file='' old=''
  stop() {
    echo "$*" >&2
    exit 1
  }

  while [ $# -gt 0 ]; do
    [ $# -gt 1 ] || stop "$1 is not an option, or its value is missing."
    case $1 in
      --from) from=$2 ;;
      --server) server=$2 ;;
      --apps) apps=$2 ;;
      *) stop "$1 is not an option." ;;
    esac
    shift 2
  done

  system=$(uname -s)
  case "$system $(uname -m)" in
    "Linux x86_64") file=vindu-linux-x64 ;;
    "Linux aarch64" | "Linux arm64") file=vindu-linux-arm64 ;;
    # uname says x86_64 in a terminal that runs under Rosetta.
    Darwin*) [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" != 1 ] || file=vindu-darwin-arm64.zip ;;
  esac
  [ -n "$file" ] || stop "vindu runs on Linux (x64 or arm64) and on Macs with Apple silicon, not on this machine. Nothing was changed."

  if [ "$system" = Linux ]; then
    systemctl --user show-environment >/dev/null 2>&1 || stop "vindu needs systemd with a user session, and there is none here. A system without it is not supported yet.
If this system has systemd, sign in directly as the user who will run vindu, not with su or sudo, and try again. Nothing was changed."
  else
    # sudo keeps HOME on a Mac, so root would own the files in it and the runner could not read them.
    [ "$(id -u)" != 0 ] || stop "Run this without sudo, as the person who will use vindu. Nothing was changed."
    [ -w "$apps" ] || stop "Only an administrator of this Mac can put an app into $apps. Sign in as one and try again. Nothing was changed."
  fi

  if [ -z "$from" ]; then
    case $releases in https://*) ;; *) stop "This copy of the installer has no release address. Use the one from the releases page. Nothing was changed." ;; esac
  fi

  bin=$HOME/.local/bin/vindu
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' HUP INT TERM

  # --- Download and check ---

  echo "Getting vindu ..."
  for name in "$file" SHA256SUMS; do
    if [ -n "$from" ]; then cp "$from/$name" "$tmp/$name"
    else curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 30 -o "$tmp/$name" "$releases/latest/download/$name"
    fi || stop "$name could not be read. Nothing was changed."
  done
  expected=$(awk -v file="$file" '$2 == file { print $1 }' "$tmp/SHA256SUMS")
  if command -v sha256sum >/dev/null; then actual=$(sha256sum <"$tmp/$file"); else actual=$(shasum -a 256 <"$tmp/$file"); fi
  [ "${actual%% *}" = "$expected" ] || stop "The checksum of $file is wrong, so the file is damaged or not ours. Nothing was changed. Try again in a few minutes."

  # --- Install ---

  # "vindu uninstall" and a second installer take the same lock. It is on the home folder itself, so it leaves no file, and the
  # system frees it when this script ends, also after a crash. A Mac has no flock command. The lock stays with 9 when perl ends.
  # shortcut: a home folder that knows no locks, as some on a network, is no reason to stop. Then nothing keeps the two apart.
  exec 9<"$HOME"
  if [ "$system" = Linux ]; then flock -w 5 -E 75 9
  else /usr/bin/perl -e '$SIG{ALRM} = sub { exit 75 }; alarm 5; open L, "<&=9"; flock L, 2'
  fi || [ $? != 75 ] || stop "vindu is being removed from this machine, or installed in another window. Nothing was changed. Try again when that is done."
  trap 'rm -rf "$tmp" "$bin.new"' EXIT

  if [ "$system" = Linux ]; then
    unit=$HOME/.config/systemd/user/vindu.service
    [ ! -e "$bin" ] || old=yes
    mkdir -p "$HOME/.local/bin"
    cp "$tmp/$file" "$bin.new"
    chmod 755 "$bin.new"
    "$bin.new" --version >/dev/null 2>&1 || stop "This program does not run on this system. Nothing was changed."
    [ -z "$old" ] || cp -p "$bin" "$tmp/old"
    trap '' HUP INT TERM # until the new version runs: the end of this script deletes the old one
    mv -f "$bin.new" "$bin"

    # systemd says yes before the program has begun, and starts one that ends again after 2 seconds, as a new process.
    process() { systemctl --user show -p MainPID --value vindu.service; }
    stays() { was=$(process); sleep 3; [ "${was:-0}" != 0 ] && [ "$was" = "$(process)" ]; }
    # "service on" leaves a running program alone, and that is the old one.
    start() { "$bin" service on >/dev/null && { [ -z "$old" ] || systemctl --user restart vindu.service; } && stays; }
    if ! start; then
      if [ -n "$old" ]; then
        cp -p "$tmp/old" "$bin.new" && mv -f "$bin.new" "$bin" && start || stop "The new version did not start, and the old one could not be started again. Try again."
        stop "The new version did not start, so the old one is back and runs."
      fi
      systemctl --user disable --now vindu.service >/dev/null 2>&1 || true
      rm -f "$unit" "$bin"
      systemctl --user daemon-reload || true
      stop "The service did not start, so what was installed is removed again."
    fi

    # Without polkit the second command is refused even when lingering is on already.
    [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] || loginctl --no-ask-password enable-linger >/dev/null 2>&1 || echo "
One step needs an administrator: vindu must be allowed to run while you are not signed in. Type this:

    sudo loginctl enable-linger $(id -un)

Without it vindu stops when you sign out and starts when you sign in again."

    case ":$PATH:" in
      *":$HOME/.local/bin:"*) ;;
      *) echo "
To type vindu without its folder, add this line to the settings file of your shell, such as ~/.bashrc:

    export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
    esac
  else
    app=$apps/VinduRunner.app
    mkdir "$tmp/new"
    ditto -x -k "$tmp/$file" "$tmp/new" || stop "The app could not be unpacked. Nothing was changed."
    [ -f "$tmp/new/VinduRunner.app/Contents/Resources/after-install.sh" ] || stop "This download is not complete: after-install.sh is missing in the app. Nothing was changed."
    trap '' HUP INT TERM # until the new version runs: the end of this script deletes the old one
    if [ -e "$app" ]; then
      mv "$app" "$tmp/old" || stop "The old app belongs to another account, so only an administrator can remove it. Type this, then try again:

    sudo rm -rf '$app'"
    fi
    mv "$tmp/new/VinduRunner.app" "$app" || {
      [ ! -e "$tmp/old" ] || mv "$tmp/old" "$app"
      stop "The app could not be put into $apps."
    }
    after=Contents/Resources/after-install.sh
    sh "$app/$after" || {
      [ $? != 78 ] || stop "
vindu $("$bin" --version) is installed, but it does not run yet. Do what is written above.
If this Mac is not connected to a board yet, connect it after that: ~/.local/bin/vindu pair${server:+ --server $server}"
      [ -e "$tmp/old" ] || stop "The app is in $apps, but it could not be set up. Try again."
      rm -rf "$app" && mv "$tmp/old" "$app" && sh "$app/$after" || stop "The new version could not be set up, and the old one could not be started again. Try again."
      stop "The new version could not be set up, so the old one is back. To see if it runs, type: ~/.local/bin/vindu status"
    }
  fi
  exec 9<&-
  trap 'exit 1' HUP INT TERM
  trap 'rm -rf "$tmp"' EXIT # the other file can be one of another installer by now
  echo "
vindu $("$bin" --version) is installed."

  # --- Connect ---

  # Only the runner knows if a pairing still counts. A file of one does not say so.
  case $("$bin" status 2>&1 || true) in
    *'Type `vindu pair`'*) ;;
    *'Machine: '*)
      echo "This machine is connected already, so it needs no new code. To connect it to another vindu account: ~/.local/bin/vindu pair"
      return ;;
  esac

  name_folder="type: ~/.local/bin/vindu source on git --folder <path>"
  no_folder="No commits are counted yet. To name the folder with your code, $name_folder"
  if grep -q '"git"' "$HOME/.vindu/config.json" 2>/dev/null; then
    : # chosen in an earlier try
  elif [ ! -t 1 ] || [ -n "${CI:-}" ] || ! (: </dev/tty) 2>/dev/null; then
    echo "$no_folder"
  else
    default=''
    for name in src code projects dev repos Developer; do
      [ ! -d "$HOME/$name" ] || { default="~/$name"; break; }
    done
    echo "
Where is your code? vindu counts your commits in the repositories in this folder and one level below it.
It sends their names and the times of your commits, not the code and not the path."
    while :; do
      # A key pressed before the question is no answer to it, so what waits in the terminal is thrown away.
      if was=$(stty -g </dev/tty) && stty -icanon min 0 time 0 </dev/tty; then
        cat </dev/tty >/dev/null
        stty "$was" </dev/tty
      fi
      if [ -n "$default" ]; then printf 'Folder [%s], or skip: ' "$default"; else printf 'Folder, or Enter to skip: '; fi
      # Without -r, because a folder dropped on a terminal arrives as My\ code. The end of the input is a skip.
      read folder </dev/tty || { folder=skip; echo; }
      folder=${folder:-$default}
      case $folder in
        '' | skip | Skip)
          echo "$no_folder"
          break ;;
        "~" | "~/"*) folder=$HOME${folder#"~"} ;;
      esac
      # The runner checks the folder and says what is wrong with it.
      if "$bin" source on git --folder="$folder" </dev/null >/dev/null; then
        echo "vindu counts your commits in $folder. To change the folder, $name_folder
To stop that, type: ~/.local/bin/vindu source off git"
        break
      fi
    done
    echo
  fi

  again="~/.local/bin/vindu pair${server:+ --server $server}"
  echo "Now connect it to your board. For a new code later, type: $again
"
  "$bin" pair ${server:+--server "$server"} </dev/null || stop "vindu is installed, but this machine is not connected to a board yet. To try again: $again"
}
main "$@"
}
