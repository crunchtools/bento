# Manual QA: Slack

25 cases, most important first. Read the [README](README.md) first: it covers when to run this, the safety rules and how to report.

Cases marked **write** send something or change something in the account.

## Before you start

- Post only in your self-DM, the Slack DM with yourself. Every write case runs there.
- Never post to a channel or to another person. This is a real workplace Slack. That means replying in a channel's thread isn't checked by hand here.
- SL-12 (mentions) needs real activity from someone else. Note the kind of conversation you used, never its name or text.

## Core (weight 5): every day, data at stake

### SL-01: A new DM arrives
**Action:** read

1. Have someone DM you in Slack, or post to your self-DM from your phone.
2. Watch Bento's inbox without opening Slack.

**Pass when:** Within a minute the DM jumps to the top of Bento with the right time, shows unread, and the message is in the thread when you open it.

### SL-02: Send in an existing DM (**write**)
**Action:** reply

1. Open your self-DM in Bento.
2. Type a message and press Send.
3. Start typing something in another Slack conversation, then send a second message from Bento without finishing it.

**Pass when:** Each message posts once in your Slack self-DM, and Bento's Sending bubble turns into the real message. What you were typing in Slack is untouched, and none of Bento's text is left in a Slack message box.

### SL-03: Reply in a thread in your self-DM (**write**)
**Action:** reply

1. In your self-DM, start a thread on one of your messages from Slack.
2. In Bento, reply in that thread.

**Pass when:** The reply posts once inside that thread in Slack, not as a new top-level message.

### SL-04: New message from scratch (**write**)
**Action:** new_message

1. Press Compose in Bento and choose Slack.
2. Pick yourself as the recipient, write a message, and Send.

**Pass when:** It posts once in your self-DM; Bento shows it there, not as an email draft. Cc and Subject are hidden.

### SL-05: Your self-DMs land in the inbox (**write**)
**Action:** read

1. Post to your self-DM in Slack.

**Pass when:** It shows in Bento's inbox as a note to yourself, once.

### SL-06: No misfiles or duplicates
**Action:** read

1. Use Slack normally for 30 minutes across DMs, group DMs and channels.
2. Compare several conversations in Bento with Slack.

**Pass when:** Every message sits in its own conversation and thread, once. Nothing from one channel shows up in another.

### SL-07: Unread matches Slack
**Action:** read

1. Leave a new DM unread, check Bento.
2. Read it in Slack, wait a minute, check Bento again.

**Pass when:** Bento shows it unread, then read once you've read it in Slack.

## Important (weight 3)

### SL-08: React to a message (**write**)
**Action:** react

1. React with a thumbs-up to a message in your self-DM from Bento.

**Pass when:** The reaction shows on that message in Slack within seconds, and in Bento at once.

### SL-09: Remove a reaction (**write**)
**Action:** react

1. Remove the reaction you just added, from Bento.

**Pass when:** It disappears in Bento at once and in Slack within seconds.

### SL-10: Channel, DM and group DM told apart
**Action:** read

1. Look at one channel, one DM and one group DM in Bento.

**Pass when:** Each carries the right chip and name (#channel, person, or the group's members), matching Slack.

### SL-11: Thread replies grouped under their root
**Action:** read

1. Open a channel thread with several replies in Bento.

**Pass when:** Replies sit under their root message in order, not scattered as separate conversations.

### SL-12: Mentions surface
**Action:** read

1. Have someone @mention you in a channel.

**Pass when:** Bento shows the mention in the inbox with the right channel and sender, unread.

### SL-13: Edits and deletes reflected (**write**)
**Action:** read

1. In your self-DM in Slack, edit one of your messages, then delete another.

**Pass when:** Bento shows the edited text and drops the deleted message within a minute.

### SL-14: List complete, ordered, real times
**Action:** read

1. Compare Bento's Slack conversations with Slack's sidebar, newest first.

**Pass when:** Every recent conversation appears once, newest first, with Slack's times; no batch shares one placeholder time.

### SL-15: History backfill
**Action:** read

1. Open a conversation you haven't opened since Bento started.

**Pass when:** It shows its real recent history with per-message senders, not just the latest message.

### SL-16: A failed send says so (**write**)
**Action:** reply

1. Send to your self-DM while Slack can't take it (for example, with the Slack tab closed long enough to time out).

**Pass when:** Bento marks the message Not sent with Retry, Edit and Dismiss; nothing claims it sent.

### SL-17: Mark as unread and read (**write**)
**Action:** mark_read

1. Mark your self-DM unread from Bento, then read.

**Pass when:** Slack shows it unread, then read, within a minute each.

### SL-18: Survives an extension reload
**Action:** read

1. Reload the Bento extension, then keep using Bento and Slack.

**Pass when:** New messages keep arriving, sends work, and nothing is duplicated.

## Edge cases (weight 1)

### SL-19: Open in Slack
**Action:** trust

1. In a Bento thread, use Open in Slack.

**Pass when:** Slack opens on that exact conversation (and thread, for a reply).

### SL-20: Controls are honest
**Action:** trust

1. Hover every toolbar button on a Slack thread.

**Pass when:** Every control either works or is greyed out with a reason Slack has no such thing.

### SL-21: Archive in Bento (**write**)
**Action:** archive

1. Archive your self-DM in Bento.

**Pass when:** It leaves Bento's inbox and is findable in Archived; Slack itself is untouched, and Bento says so.

### SL-22: Files and attachments shown honestly
**Action:** open_attachments

1. Open a conversation with a file, an image and a link unfurl.

**Pass when:** Each shows as a clear placeholder with its name in the right place; nothing broken or blank.

### SL-23: Older history
**Action:** read

1. In a long conversation in Bento, scroll up past the loaded messages.

**Pass when:** Older messages load in order, with no gaps or repeats.

### SL-24: Huddles, bots and system messages
**Action:** read

1. Open a channel with a bot post, a huddle notice and a join message.

**Pass when:** They show as what they are, never as a DM from a person and never as unread noise.

### SL-25: Message text never logged
**Action:** trust

1. After a session, read Bento's server log and the extension's diagnostics.

**Pass when:** No message text appears anywhere; diagnostics are counts and codes only.
