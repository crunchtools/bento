# Bento — Chrome extension

Pulls your open Gmail and Slack into your local
[Bento](https://github.com/crunchtools/bento) inbox. It reads the message lists
already rendered on those pages and sends a few fields per message to the Bento
container running on your own machine (`http://127.0.0.1:8765`).

No OAuth. It uses the sessions you already have open, from inside those tabs.
Mostly it reads the page; Gmail's raw message source and Slack's read-only web
API are fetched same-origin from the logged-in tab. Slack's session token is
read from the web client's local storage for those calls and stays in the tab's
memory. No cookie or token is ever sent to Bento, stored or logged; Bento gets
only message fields (sender, subject, snippet, date, body text, and ids) and the
files on a Slack or LinkedIn message, which the extension fetches from
files.slack.com or, in the LinkedIn tab, from LinkedIn. A file on a Google
Messages text is taken from the page by pressing its own Download button and
keeping the file back from the browser, so nothing is saved to your computer.
What it changes through Slack's API is limited in code to closing or reopening a DM,
marking one read or unread, and adding or removing your own reaction.

## Sync happens on its own

Once installed, you don't have to click anything. Three triggers keep Bento in
step with what's on screen:

1. **Live** — a watcher on each Gmail/Slack tab notices when the list changes
   and sends the new messages immediately.
2. **Every 5 minutes** — a periodic sweep catches anything missed.
3. **On Refresh** — when you hit Refresh in the Bento web client, the extension
   re-scrapes every open Gmail/Slack tab right away. (This open connection is
   also how the container knows a browser is attached.)

The toolbar button is an optional manual "sync now".

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder (`extension/chrome`).
4. Open Gmail (`https://mail.google.com/`) and/or Slack
   (`https://app.slack.com/`).
5. Keep those tabs open. Make sure your local Bento container is running on
   `http://127.0.0.1:8765`.

Automatic syncs are quiet (a brief count on the toolbar badge, `!` if Bento is
unreachable). A manual sync via the toolbar button shows a notification.

## What gets sent

Per message: `source` (`gmail`/`slack`), `source_message_id` and
`source_thread_id` when the page exposes them, `from_name`, `from_address`
(empty for Slack), `subject` (the Gmail subject, or the Slack channel/DM name),
`date`, `snippet`, `body_text`, and `body_html`. Plus the logged-in `account`
read from the page, e.g. `you@example.com`. Up to 200 rows per source per sync,
and only new or changed rows are sent (the server is idempotent either way).
