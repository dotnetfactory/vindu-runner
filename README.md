# vindu runner

The runner is the small program behind [vindu](https://www.vindu.day). It runs on your Macs and Linux machines, reads the numbers you turn on, and sends them to your board. You need a vindu account to use it, but not to [see what it would send](#see-it-before-you-connect).

This repository is a copy of the runner's folder in vindu's own repository. Each release is one commit.

## Install

On the machine that you want on your board, as the person who uses it, without `sudo`:

```sh
curl -fsSL https://github.com/dotnetfactory/vindu-runner/releases/latest/download/install.sh | sh
```

The installer downloads one file, compares its checksum, starts the runner, asks for the folder with your code and prints a code to connect with. Open the address it shows, sign in, type the code and give the machine a name. That connects the machine to your board.

The folder is for [`git`](#what-it-reads), which counts your commits. Enter takes the folder in brackets, and `skip` leaves `git` off. Without a terminal, or when `CI` is set, the installer does not ask. To name or change the folder later: `vindu source on git --folder <path>`.

The installer never runs `sudo`. On some Linux systems it prints one `sudo` command for you to type, so that the runner keeps running while you are signed out.

Before you run it you can read it: [`install.sh`](install.sh). The same line updates a runner that is there already. The runner does not update itself.

It works on:

- **Macs with Apple silicon.** The app is signed, and Apple checked it. It goes into `/Applications`. Tested on macOS 26 and 27.
- **Linux with systemd**, x64 and arm64. Tested on Ubuntu 24.04 on arm64. Not tested: x64 and other Linux systems.

If the shell does not find `vindu`, add the line that the installer prints to the settings file of your shell and open a new terminal. Until then type `~/.local/bin/vindu` in its place.

## What it reads

Two sources are on after you connect the machine, and `git` too if you gave the installer a folder. Each of the others is off until you type its command on that machine. The board cannot turn a source on.

| Source | Reads | Turn it on |
|---|---|---|
| `machine` | CPU, memory, disk, and the names and states of the services of your account | On from the start |
| `ai_tools` | The session logs of Claude Code and Codex, if this machine has them, also those of more accounts in folders such as `~/.claude2` and `~/.codex2`. It counts sessions and tokens, and takes the weekly limit of Codex | On from the start |
| `git` | The times and first lines of your own commits, in the folders you name | `vindu source on git --folder <path>` |
| `script` | What a program of your own prints | `vindu source on script --name <name> --path <file> --every <minutes>` |
| `github` | Open pull requests and issues, how many were opened, merged or closed on each of the last 30 days, and the newest workflow runs, through the sign-in of `gh` | `vindu source on github` |
| `stripe` | Subscriptions, revenue, also for each of the last 30 days, and product names, with a restricted key that can only read | `vindu source on stripe` |
| `analytics` | Visitors, sessions and page views of one Google Analytics property, also for each of the last 30 days | `vindu source on analytics --property <id>` |

[`docs/permissions.md`](docs/permissions.md) says which permission GitHub, Stripe and Google Analytics need, why, and how to make the key.

A program for `script` prints its numbers as JSON. [This one](https://www.vindu.day/help/push#script) is made to be copied, and [your own AI can write one](#build-a-widget-with-your-own-ai).

Nothing you turned on for one account goes to another. When you connect the machine again with the same account, everything stays as it was. With another account, or an account whose address has changed, the runner first turns off every source, forgets what it has not sent, and lists what was on and what to type for each. An account that was deleted and made again with the same address is another account. So is any account the first time you connect a machine again that a version before 0.1.1 connected. Your stored keys stay on the machine.

`vindu status` shows what is on. `vindu source off <name>` stops a source. `vindu source remove <name>` stops it and deletes its data on the board.

## What it sends

The runner calls only `www.vindu.day`, and the provider of a source you turned on. Nothing connects to your machine from outside.

- **When you connect:** the name of the computer, its system and processor type, and the version of the runner.
- **While it runs:** which sources are on and how they are doing, and the results of these sources: numbers, and short texts that belong to them. The texts are the names of services, repositories, workflows and products.
- **When your own AI [builds a widget](#build-a-widget-with-your-own-ai):** the files of the widget and, if it has a script, what one run of the script printed. vindu answers with the names of your data. The text of the script stays on your machine.
- **Not sent:** your keys, the text of your AI sessions, commit messages, and the paths of the folders and files you named. The name of a repository's own folder is sent, because it is the name of the repository on your board.
- **From your own program:** everything it prints as data goes to the board, texts too. Its error output stays on your machine.

The keys of your services stay on your machine. The runner sends a key only to its own provider.

With no connection the runner keeps up to six hours of numbers in memory and sends them later. When it is updated or the machine restarts before that, those numbers are lost. While the machine sleeps, nothing is counted, so your history has a gap there.

Settings, keys and a small log are in `~/.vindu`. Only your account and an administrator can open these files.

## See it before you connect

`vindu preview` reads the sources that are on from the start, once, and prints what a push to your board would hold, first in lines to read and then as the JSON itself. It works before you connect: when the installer shows its code, press Control-C.

For another source, name it with its options, such as `vindu preview git --folder <path>`. That does not turn it on.

It calls nothing at vindu, stores nothing and changes no setting. The data comes from the same code that makes a real push. The source itself runs as always: `github`, `stripe` and `analytics` ask their provider, and `script` starts your program. On a machine that is connected it shows the sources that are on now, as a first push would hold them. If your script prints one of your stored keys, the preview says so and shows nothing of that script, because a push would not send it either. vindu knows a key as you stored it, also as a number or broken over two lines, and the private key inside the file for `analytics`. It does not know a key that your own script has changed or cut.

## Build a widget with your own AI

Your own Claude Code or Codex can build a widget with you in a chat. It uses no credits of vindu. Press "Use my own AI" on your board, open Claude Code or Codex on this machine and paste the text that the board gives you. The code in it works for one day and on one machine. The AI then runs these commands itself:

- `vindu guide` prints how a widget is built. It is part of the runner and calls nobody.
- `vindu keys <code>` prints the names of all your data on vindu, with their units and fields. It never prints a value.
- `vindu draft <code> <folder>` checks the widget in this folder and sends it to your board as a private preview. Only you can add it, with "Add to board".
- `vindu finish <code>` starts the script of a widget that you added. You need it only if the script did not start by itself.

No command asks a question, because an AI would answer it.

If the data is not on vindu yet, your AI makes a script that brings it:

- With the draft, vindu copies the script to `~/vindu-scripts/<name>` and runs it there once, for at most 30 seconds, with an almost empty environment. Later runs get the same one. **What this run prints goes to vindu before you have seen it.** You see it at the preview. It is deleted when you add or discard the draft.
- If the data is at a service that needs a login, your AI asks you to type `vindu secret set <NAME>` in a terminal window of your own. The key stays on this machine. vindu gives it only to a script with the line `# vindu secrets: <NAME>` near its top. Your AI does not need to see the key, so never paste it into the chat. To delete it: `vindu secret remove <NAME>`.
- No run that prints one of your stored keys is sent, neither the first one nor a later one. vindu knows a key as you stored it, not one that the script has changed or cut.
- When you press "Add to board", vindu starts the script by itself, in about a minute, and only when it is the same file as the one that you added. From then on it runs regularly. Later runs send whatever else the script prints then, without asking again.
- The script before it stays beside the new one as `before`. The script of another chat, or one of your own, is never replaced.
- If you turned your scripts off, none of these commands turns them on again.

The script runs before you have said yes to anything, with all the rights of your account. Your AI can start programs on this machine without vindu too. The button on the board decides what is on your board, and does not guard your machine.

## On your board

[The help](https://www.vindu.day/help) goes on where this page ends: how to [ask for a widget](https://www.vindu.day/help/widgets), and how to [send your own data](https://www.vindu.day/help/push) from a script, a server or an iPhone, with a push key and without this runner. [What vindu stores](https://www.vindu.day/help/data) is there too.

## What it does not protect against

- **Other programs of your account.** They can read `~/.vindu`, with the keys in it, and change the settings. The files are not encrypted.
- **Your own program in `script`.** It runs with all the rights of your account, also one that your AI wrote. The runner does not look at what it does.
- **The sign-in of `gh`.** GitHub has no permission that only reads private repositories, so that sign-in could also write. The runner only reads with it.
- **Someone with access to vindu's servers.** What you turn on is stored there, and it is not encrypted in a way that only you can open. Turn on only what you want there.
- **A stolen release page.** The checksums lie beside the files. They find a damaged download, not a swapped one. The Mac app also has a signature. The Linux files have none.
- **Mistakes we did not find.** Nobody outside vindu has reviewed this code.

## Remove it

```sh
vindu uninstall
```

This removes the program, its settings and its keys. The scripts in `~/vindu-scripts` stay, because they are yours: delete that folder too if you do not need them. What was sent stays on your board until you delete it there. Remove the machine there too, under Settings, Machines. [All the steps](https://www.vindu.day/help/remove), also for your account.

## Build it yourself

You need [Bun](https://bun.sh) 1.4.3.

```sh
bun install --frozen-lockfile
bun test
bash scripts/build.sh
```

The program is then in `dist/vindu`.

Questions, and mistakes that matter for security: support@vindu.day.

[MIT license](LICENSE)
