# Manual QA: LinkedIn

25 cases, most important first. Read the [README](README.md) first: it covers when to run this, the safety rules and how to report.

Cases marked **write** send something or change something in the account.

## Before you start

- Send only to yourself, or to the one test contact the owner names for the run. Every write case runs there.
- Never run fast automation in a LinkedIn tab the owner is using. Use a spare tab.
- LI-25 (delete) can't be undone. Run it last.

## Core (weight 5): every day, data at stake

### LI-01: Conversation list ingested
**Action:** read

1. Open linkedin.com/messaging in Chrome with Bento running.
2. Compare Bento's LinkedIn conversations with LinkedIn's list.

**Pass when:** Every recent conversation appears in Bento once, with the right person or group name, newest first.

### LI-02: A new message arrives
**Action:** read

1. Message yourself from the LinkedIn app, or have the named test contact message you.
2. Watch Bento without opening the conversation.

**Pass when:** Within a minute the conversation jumps to the top of Bento with the right time, shows unread, and the message is in the thread when you open it.

### LI-03: Send in an existing conversation (**write**)
**Action:** reply

1. Open your conversation with yourself (or the named test contact) in Bento.
2. Type a message and press Send.

**Pass when:** It posts once in that LinkedIn conversation, and Bento's Sending bubble turns into the real message.

### LI-04: New message from scratch (**write**)
**Action:** new_message

1. Press Compose in Bento and choose LinkedIn.
2. Pick yourself or the named test contact, write a message, and Send.

**Pass when:** LinkedIn sends it once to that person; Bento shows it in that conversation, not as an email draft. Cc and Subject are hidden.

### LI-05: No misfiles or duplicates
**Action:** read

1. Switch between several LinkedIn conversations for 30 minutes while messages come in.
2. Compare a few conversations in Bento with LinkedIn.

**Pass when:** Every message sits in its own conversation, once. Nothing from one person shows up in another's thread.

### LI-06: Unread matches LinkedIn
**Action:** read

1. Leave a new message unread, check Bento.
2. Read it on LinkedIn, wait a minute, check Bento again.

**Pass when:** Bento shows it unread, then read once you've read it on LinkedIn.

## Important (weight 3)

### LI-07: Reply to a message (**write**)
**Action:** reply

1. In Bento, reply in your self-conversation.

**Pass when:** It posts once in the right conversation; if LinkedIn has no quoted reply, Bento's Reply sends a plain message and says so.

### LI-08: React to a message (**write**)
**Action:** react

1. React to a message in your self-conversation from Bento.

**Pass when:** The reaction shows on that message on LinkedIn within seconds; if LinkedIn doesn't support it there, the control is greyed out with the reason.

### LI-09: Remove a reaction (**write**)
**Action:** react

1. Remove the reaction you just added, from Bento.

**Pass when:** It disappears in Bento at once and on LinkedIn within seconds.

### LI-10: Group conversations and senders
**Action:** read

1. Open a group conversation in Bento.

**Pass when:** Each message shows the person who sent it, matching LinkedIn, never the group name.

### LI-11: Sponsored messages and InMail handled honestly
**Action:** read

1. Find a Sponsored message and an InMail in LinkedIn.
2. Look for them in Bento.

**Pass when:** Sponsored messages are labelled as such and kept out of the main inbox; InMail shows with its label, and neither poses as a personal DM.

### LI-12: Archive (**write**)
**Action:** archive

1. Archive your self-conversation from Bento.
2. Then send yourself a new message.

**Pass when:** It moves to Archived on LinkedIn; the new message brings it back to the inbox in both.

### LI-13: Mark as unread (**write**)
**Action:** mark_unread

1. Mark your self-conversation unread from Bento.

**Pass when:** LinkedIn shows it unread within a minute; reading it clears it in both.

### LI-14: List complete, ordered, real times
**Action:** read

1. Compare Bento's LinkedIn list with LinkedIn's, newest first.

**Pass when:** Every recent conversation appears once, in LinkedIn's order, with LinkedIn's times; no batch shares one placeholder time.

### LI-15: Never-opened conversations show their history
**Action:** read

1. Find a conversation you haven't opened since Bento started.
2. Open it in Bento.

**Pass when:** It shows its real recent history with per-message senders, not just the one-line preview.

### LI-16: A failed send says so (**write**)
**Action:** reply

1. Send to yourself while LinkedIn can't take it (for example, with the LinkedIn tab closed long enough to time out).

**Pass when:** Bento marks the message Not sent with Retry, Edit and Dismiss; nothing claims it sent.

### LI-17: Survives an extension reload
**Action:** read

1. Reload the Bento extension, then keep using Bento and LinkedIn.

**Pass when:** New messages keep arriving, sends work, and nothing is duplicated.

## Edge cases (weight 1)

### LI-18: Older history
**Action:** read

1. In a long conversation in Bento, scroll up past the loaded messages.

**Pass when:** Older messages load in order, with no gaps or repeats.

### LI-19: Open in LinkedIn
**Action:** trust

1. In a Bento thread, use Open in LinkedIn.

**Pass when:** LinkedIn opens on that exact conversation.

### LI-20: Controls are honest
**Action:** trust

1. Hover every toolbar button on a LinkedIn thread.

**Pass when:** Every control either works or is greyed out with a reason LinkedIn has no such thing (labels, mute where unsupported).

### LI-21: Focused and Other inbox
**Action:** read

1. Compare a conversation in LinkedIn's Other tab with Bento.

**Pass when:** Bento keeps the Focused/Other split visible (a chip or view) and doesn't drop Other conversations.

### LI-22: Attachments, links and posts shown honestly
**Action:** open_attachments

1. Open a conversation with a shared post, a file and a link.

**Pass when:** Each shows as a clear placeholder with its name in the right place; nothing broken or blank.

### LI-23: Connection requests and system notes
**Action:** read

1. Open a conversation that starts with a connection note or a LinkedIn system line.

**Pass when:** They show as what they are, never as a message from a person and never as unread noise.

### LI-24: Names and text never logged
**Action:** trust

1. After a session, read Bento's server log and the extension's diagnostics.

**Pass when:** No message text or names appear anywhere; diagnostics are counts and codes only.

### LI-25: Delete a conversation (**write**)
**Action:** delete

1. Get the owner's OK for this run first; without it, mark the case n/a. Use a throwaway conversation.
2. Delete it from Bento.

**Pass when:** Bento asks first; after you confirm, it's gone from LinkedIn.
