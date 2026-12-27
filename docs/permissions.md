# What the sources with an account may read

GitHub, Stripe and Google Analytics are off until you turn them on. Calendar and Unread counts are not in this version yet: `vindu status` lists what is. The key stays on your machine and is sent only to its own provider. Every call only reads. If a permission is missing, `vindu status` says so.

A script that your own Claude Code or Codex writes for a widget needs nothing from this file. It has all the rights of your account, as every own script has, and can use programs that are signed in on this machine, such as `gh`. If it needs a key, you store it yourself with `vindu secret set <NAME>`, and the runner gives it to the scripts that name it. `vindu add` runs it once and sends what it prints to vindu at once. Nobody has seen that before, and the widget is on your board directly. Later runs send whatever it prints then, without asking again.

A list item (`-`) in this file is always one permission, and a `##` heading is always one source. The board's source cards and the tests read this file.

## GitHub

Uses the sign-in of GitHub's own command line program, `gh`. vindu never sees that sign-in: it asks `gh`, and `gh` asks GitHub.

- **repo**: to count pull requests and issues and to see the newest workflow run, also in private repositories. This permission could also write. GitHub has no smaller one for private repositories in `gh`. vindu makes only these calls, and all of them read: `GET /user`, `GET /user/repos`, `GET /search/issues`, `GET /repos/{owner}/{name}/actions/runs`, `POST /graphql`. The last one holds only searches: GitHub takes many in one call, and such a call only as a POST
- **read:org**: to know which organizations you belong to: `GET /user/orgs`

### Turn it on

1. Install `gh` from <https://cli.github.com>.
2. Sign in with `gh auth login`. It asks for both permissions by itself. To look at them: `gh auth status`.
3. Type `vindu source on github`. This also saves where `gh` is. Type it again if you move `gh`.

### What is counted, every 15 minutes

Open pull requests and open issues in the repositories of your account and of the organizations you belong to, without archived repositories. To compare, open <https://github.com/issues> and search for this, with your own names:

```text
is:pr is:open archived:false (user:your-name OR org:your-organization)
is:issue is:open archived:false (user:your-name OR org:your-organization)
```

**By day**: how many pull requests were opened and merged, and how many issues were opened and closed, on each of the last 30 days, for the same names. A day begins and ends at midnight on the clock of your machine, and today is still running. Archived repositories count here, because what happened there did happen. A pull request that was closed without a merge is not counted as merged. An issue counts on the day it was closed last, and not at all while it is open again. To compare one day, search with `created`, `merged` or `closed` and the difference of your time zone:

```text
is:pr merged:2026-12-23T00:00:00-05:00..2026-12-23T23:59:59-05:00 (user:your-name OR org:your-organization)
```

All 30 days are there after the first run. Every later run counts today, yesterday and one older day again, so a change on an older day can take 8 hours to show.

With more than six names, vindu searches in groups and adds the results. The search page and vindu show only what your sign-in may see. An organization that asks for single sign-on is left out until you allow `gh` there; `vindu status` says when that happens.

The newest workflow run is shown for the 20 repositories with the latest pushes. Repositories without runs are not listed.

## Stripe

Needs a key that can only read. Stripe calls it a secret key with custom permissions, or a restricted key, and it starts with `rk_`. vindu refuses a key with full access, which starts with `sk_`, and does not send it anywhere.

- **Accounts: Read**: for the default currency of your account: `GET /v1/account`
- **Subscriptions: Read**: for recurring revenue and active subscriptions: `GET /v1/subscriptions`, `GET /v1/subscription_items`
- **Prices: Read**: for the price inside each subscription. It comes with the subscriptions: `GET /v1/subscriptions`, `GET /v1/subscription_items`
- **Coupons: Read**: for the discounts of each subscription. They come with the subscriptions: `GET /v1/subscriptions`, `GET /v1/subscription_items`
- **Products: Read**: for the names in the split by product: `GET /v1/products`
- **Charges and refunds: Read**: for revenue: `GET /v1/charges`, `GET /v1/charges/{id}`

### Make the key

1. Open <https://dashboard.stripe.com/apikeys> and click **Create secret key**. If Stripe asks how you will use the key, choose the option for your own integration.
2. On **Assign permissions to your key**, choose custom permissions. Never choose full access.
3. Set the permissions above to **Read** and leave all others at **None**. "Accounts" is in the Connect part of the page.
4. Give the key a name such as "vindu", click **Create key** and copy the key. Check that it starts with `rk_`. One that starts with `sk_` has full access.
5. Type `vindu secret set STRIPE_KEY` on your machine and paste the key.
6. Type `vindu source on stripe`.
7. After a minute, type `vindu status`. If Stripe misses a permission, its name is shown there.

### What is counted, every hour

Only amounts in the default currency of your account are counted. `vindu status` says when there are others.

**Active subscriptions** are those that Stripe calls "active" or "past due", in every currency. Not counted: trials, and subscriptions that are incomplete, unpaid, paused or canceled. One that ends at the end of its period counts until then. One whose payments you put on hold counts, because Stripe still calls it active.

**Monthly recurring revenue** is what these subscriptions bring in per month:

1. The price times the quantity, for one month: a yearly price divided by 12, a weekly one times 52 and divided by 12, a daily one times 365 and divided by 12.
2. Minus every discount that repeats and has not ended. Percentages and fixed amounts count, on the subscription and on one of its items, also when they are only for some products. A discount for one payment only is not subtracted.
3. Left out: tax, one-time payments, and prices by usage, because nobody knows them in advance. `vindu status` says when there are prices by usage. A discount that belongs to the customer and not to the subscription is left out too, because reading it needs permission to read your customers. The number is then too high.
4. If the amount of one subscription cannot be worked out, no recurring revenue and no split is sent, because it would be too low. That happens with prices in steps (tiers), prices per package, and a fixed discount on items with different periods or by usage. `vindu status` then says how many there are.

**Revenue** is the sum of successful charges in each full hour, before refunds and before Stripe's fees. Stripe's own page can show a net number, which is lower. A payment that takes days, such as a bank debit, counts in the hour in which vindu sees that it worked. A payment that Stripe shows only after its hour was sent, for example because the clock of your machine is ahead, counts in the next hour. This works for up to an hour. Payments that were already waiting when you turned the source on are not counted.

**Revenue per day** is the same sum for each of the last 30 days, today last, up to the last full hour. The days are those of the time zone in your Stripe settings; without one, those of your machine. The 30 days are there from the first run: vindu reads the payments of that time once and then adds every new hour. In what it reads this way, a payment that took days counts on the day it was made, not on the day it worked. The same happens when vindu reads the days again: after you connect the machine again, change the key to another account, or change the time zone.

With more than about 10,000 payments in 30 days, one run does not read them all. vindu then sends only the days that are complete, the newest first, and reads more with every run. `vindu status` says how many of the 30 days are there.

## Google Analytics

Needs a service account: a sign-in for programs that you make in your own Google Cloud project.

**Check this first.** Google organizations made since May 2024 block keys for service accounts by default. If Google refuses to make a key in step 3, an administrator has to allow it for your project (the rule is called `iam.disableServiceAccountKeyCreation`). Without that, this source cannot work.

- **Viewer of the property**: the role of the service account in Google Analytics, so that it can read the reports of this one property: `POST /v1beta/properties/{id}:runReport`
- **https://www.googleapis.com/auth/analytics.readonly**: the only permission vindu asks for when it signs in, so the sign-in cannot change anything: `POST /token`

### Make the key

1. In your Google Cloud project, turn on the Google Analytics Data API: <https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com>
2. Make a service account: <https://console.cloud.google.com/iam-admin/serviceaccounts>. It needs no role in the project.
3. Open it, then **Keys**, **Add key**, **Create new key**, **JSON**. A file is downloaded.
4. Open <https://analytics.google.com>, then **Admin**, **Property access management**. Add the email address of the service account with the role **Viewer**.
5. In **Admin**, **Property details**, copy the property ID. It has digits only. The one that starts with `G-` is another one.
6. Type `vindu secret set ANALYTICS_KEY < key.json`, with the name of the downloaded file. Then delete the file.
7. Type `vindu source on analytics --property <id>`.

### What is counted, every hour

**Active users** are those of one full hour, and they are 6 hours behind. Google needs 2 to 6 hours to work through new visits (<https://support.google.com/analytics/answer/11198161>), so vindu sends an hour only when it has been over for 6 hours. It does not correct an hour that it has sent. If Google takes longer or changes the number later, Google Analytics shows another one.

**Today** has active users, sessions and page views since midnight, as far as Google has worked through them. So it is too low during the day, and vindu reads it again every hour.

**Per day** has visitors, sessions and page views for each of the last 30 days, today last. Visitors are what Google calls active users. Somebody who comes on two days counts on both, so the days do not add up to the visitors of a month. vindu reads all 30 days again every hour, because Google still raises the numbers of the last days.

All of them use the time zone of the property. For small numbers, Google can hold back a part to protect visitors; `vindu status` says when it does.

## Calendar

Reads Google Calendar, iCloud, or both. It sends how many events there are today. Titles stay on your machine until you type `vindu content on calendar` there.

- **https://www.googleapis.com/auth/calendar.events.owned.readonly**: to read the events of today in your own Google calendar. It cannot change anything: `GET /calendar/v3/calendars/primary/events`
- **App-specific password of Apple**: to read the events of today in iCloud. Apple has no smaller permission: this password also opens your contacts and your mail, and with it a program could change them: `PROPFIND /`, `REPORT /{account}/calendars/{calendar}/`

### Google

vindu never sees your Google sign-in. It asks `gws`, a command line program for Google Workspace, and `gws` asks Google. It comes from Google's own GitHub organization, but Google calls it a community project and gives no support for it.

1. Install `gws` from <https://github.com/googleworkspace/cli/releases>.
2. Make a client for it. Google lets you make one that works only for your own account: <https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop>. Download its file and save it as `~/.config/gws/client_secret.json`.
3. Type `gws auth login --scopes https://www.googleapis.com/auth/calendar.events.owned.readonly,https://www.googleapis.com/auth/gmail.labels`. This one sign-in is for Calendar and for Unread counts. `gws` adds your name and your email address to what it asks Google for. vindu does not read them.
4. Type `vindu source on calendar --google`. This also saves where `gws` is. Type it again if you move `gws`.

To take it back, remove the client at <https://myaccount.google.com/connections>, or type `gws auth logout`.

### iCloud

1. Open <https://account.apple.com>, then **Sign-In and Security**, **App-Specific Passwords**, and make one with a name such as "vindu". Apple asks for two-factor authentication.
2. Type `vindu secret set ICLOUD_PASSWORD` and paste the password.
3. Type `vindu source on calendar --icloud <address>`, with the email address of your Apple Account. It stays on this machine.

To take it back, remove the password in the same place. For both accounts, name them together: `vindu source on calendar --google --icloud <address>`.

### What is counted, every 5 minutes

The events from midnight to midnight in the time zone of this machine. An event that began before today or ends after it counts too. An all-day event counts on its days, and each repetition counts on its own day. Canceled events do not count. An invitation that you declined counts until you delete it.

From Google, only your main calendar is read, and not where you work that day. From iCloud, all your calendars are read, but not calendars you subscribed to and not reminders. An event that is in both accounts counts twice. If one of two accounts cannot be read, no number is sent, because it would be too low.

After `vindu content on calendar` the start, the end and the title of up to 50 events of today are sent too. No place, no guest and no note is. iCloud always gives whole events, and your machine throws the rest away. After `vindu content off calendar` the next run takes the titles off your board.

## Unread counts

Reads how many messages in your inbox are unread, in Gmail, iCloud Mail, or both. No sender, no subject and no text is read or sent. On your board the accounts are called Google 1 and iCloud 1.

- **https://www.googleapis.com/auth/gmail.labels**: to read the number that Gmail keeps with the inbox. It gives no access to messages. It could also change your labels, and Google has no smaller permission for this call: `GET /gmail/v1/users/{userId}/labels/INBOX`
- **App-specific password of Apple**: to ask iCloud Mail for the number. Apple has no smaller permission: this password also opens your contacts and your mail, and with it a program could read and change them: `LOGIN`, `STATUS INBOX (UNSEEN)`, `LOGOUT`

### Google

The same `gws` and the same sign-in as for [Calendar](#google), steps 1 to 3. With both sources on, sign in once:

1. Install `gws` from <https://github.com/googleworkspace/cli/releases> and make a client for it at <https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop>.
2. Type `gws auth login --scopes https://www.googleapis.com/auth/calendar.events.owned.readonly,https://www.googleapis.com/auth/gmail.labels`.
3. Type `vindu source on unread --google`.

### iCloud

1. Open <https://account.apple.com>, then **Sign-In and Security**, **App-Specific Passwords**, and make one. The one for Calendar works here too.
2. Type `vindu secret set ICLOUD_PASSWORD` and paste the password.
3. Type `vindu source on unread --icloud <address>`, with the part of your iCloud Mail address before the @. If Apple refuses that, type the whole address.

To take it back, remove the password in the same place. For both accounts, name them together: `vindu source on unread --google --icloud <address>`.

### What is counted, every 5 minutes

Unread messages in the inbox. Gmail's own page can show a lower number, because it counts conversations, and with tabs only those of the first tab. vindu never adds two accounts up.
