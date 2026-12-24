# Vindu Personal

Not in version 0.1.0: the code is here to read, but no release has it yet.

The part of vindu that reads Mail, Messages, Safari and app usage on a Mac. All four are off until you type `vindu source on <name>`.

It is a program of its own, because macOS gives a program's folders to everything that program starts. The vindu runner starts other programs, such as `git` and your scripts. This one starts nothing, takes no command and shows no window. macOS starts it every 15 minutes. It reads what is on, sends it to your board and ends. It sends to `https://www.vindu.day` only: that address is in the signed program, not in a setting.

## What it reads and sends

| Source | Folder to allow | Numbers | Text, only after `vindu content on <name>` |
|---|---|---|---|
| `mail` | `~/Library/Mail` | unread mail in the inboxes, mail of today that is still in an inbox | sender, subject and time of the last 10 |
| `messages` | `~/Library/Messages` | unread messages, received today, sent today | sender, text and time of the last 10 received |
| `safari` | `~/Library/Safari` | pages opened today on this Mac, not on your other devices | title, address without what follows `?` or `#`, and time of the last 10 |
| `app_usage` | `~/Library/Application Support/Knowledge` | minutes in apps today | the 10 apps used longest today, with minutes |

It opens these files for reading only and makes no copy. When it cannot read one, or does not know its layout, it sends nothing for it, never a zero. "Today" starts at midnight of this Mac.

After `vindu content off <name>` the next run sends an empty text, so the last 10 go away on the board too. That works only while the source is on. `vindu source remove <name>` deletes everything of a source at once.

## Permission

`vindu source on <name>` opens the right page of System Settings and names the folder. The permission is for that one folder. vindu never asks for Full Disk Access. macOS says there that the app could also change the files, because it has no permission for reading only.

To take it back, switch the folder off in System Settings, Privacy & Security, Files & Folders, VinduPersonal. `vindu uninstall` removes both programs, but the entries in System Settings stay until you remove them there.

`vindu status` shows for each source whether it is on and when it was last read, also after you took a folder back. The log of macOS gets one word per run, `ran` or `failed`.

## What it does not protect against

Other programs of your account can change the settings that it reads. Such a program could turn a source and its text on, and put the token of another vindu account in place of yours. Then what the folders you allowed hold would go to that account.

## For developers

`swift test` checks reading and sending with made-up stores. `bash test/run.sh no-grants` installs the app in a virtual machine and shows that nothing leaves without a permission. `bash test/run.sh` does the same with a signed app, and again with permissions, made-up stores and an update. An app for a test sends only to a stand-in on the same Mac, `http://127.0.0.1:8787`.

`macos/build.sh` of the runner builds the app. Which sources a version has is in `MAC_SOURCES_SHIPPED` in its `src/protocol.ts`.
