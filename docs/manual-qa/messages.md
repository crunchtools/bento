# Manual QA: Google Messages

25 cases, most important first. Read the [README](README.md) first: it covers when to run this, the safety rules and how to report.

Cases marked **write** send something or change something in the account.

## Before you start

- Run every write case in your text conversation with yourself, unless the case says otherwise.
- Never open a second messages.google.com tab. It breaks pairing with the phone. If a case closes the tab, reopen just one.
- GM-25 (delete) can't be undone. Run it last.

## Core (weight 5): every day, data at stake

### GM-01: A new text arrives in an existing conversation
**Action:** read

1. Text yourself from another phone, or have someone text you in a conversation you already have.
2. Watch Bento's inbox without opening the conversation.

**Pass when:** Within a minute the conversation jumps to the top of Bento with the right time, shows unread, and the new message is in the thread when you open it.

### GM-02: Send a text in an existing conversation (**write**)
**Action:** reply

1. Open your text conversation with yourself in Bento.
2. Type a message and press Send.

**Pass when:** It sends once from Google Messages in that conversation, and Bento's Sending bubble turns into the real message.

### GM-03: Start a new conversation from scratch (**write**)
**Action:** new_message

1. Press Compose in Bento and choose Google Messages.
2. Pick yourself as the recipient, write a message, and Send.

**Pass when:** Google Messages sends it once to you; Bento shows it in that conversation, not as an email draft. Cc and Subject are hidden.

### GM-04: Texts you send yourself land in the inbox (**write**)
**Action:** read

1. Text yourself from your phone.

**Pass when:** It shows in Bento's inbox as a note to yourself, once, not hidden as sent-only.

### GM-05: No misfiles or duplicates
**Action:** read

1. Switch between many conversations in Google Messages for 30 minutes while texts come in.
2. Compare a few conversations in Bento with Google Messages.

**Pass when:** Every message sits in its own conversation, once. Nothing from one person shows up in another's thread.

### GM-06: Unread matches Google Messages
**Action:** read

1. Leave a new text unread, check Bento.
2. Read it in Google Messages, wait a minute, check Bento again.

**Pass when:** Bento shows it unread, then read once you've read it in Google Messages.

### GM-07: Pairing is never broken
**Action:** trust

1. Use Bento normally for an hour with your one Google Messages tab open.
2. Check your phone's Device pairing list and the tab.

**Pass when:** Bento never opens a second messages.google.com tab, the tab stays paired, and your phone shows no new pairing prompt.

## Important (weight 3)

### GM-08: Reply to a specific message (**write**)
**Action:** reply

1. In Bento, hover a message in your self-conversation and choose Reply.
2. Write a reply and Send.

**Pass when:** Google Messages shows it as a reply to that exact message (on RCS), posted once in the right conversation; on SMS Bento greys Reply out with the reason.

### GM-09: React to a message (**write**)
**Action:** react

1. React with a thumbs-up to a message in your self-conversation from Bento.

**Pass when:** The reaction shows on that message in Google Messages within seconds, and in Bento at once.

### GM-10: Remove a reaction (**write**)
**Action:** react

1. Remove the reaction you just added, from Bento.

**Pass when:** It disappears in Bento at once and in Google Messages within seconds.

### GM-11: Group senders are right
**Action:** read

1. Open a group text in Bento.

**Pass when:** Each message shows the person who sent it, matching Google Messages, never the group name or a phone number.

### GM-12: Conversation list complete, ordered, real times
**Action:** read

1. Compare Bento's Google Messages conversations with messages.google.com, newest first.

**Pass when:** Every recent conversation appears once, newest first, with Google Messages' times; no batch shares one placeholder time.

### GM-13: Never-opened conversations show their history
**Action:** read

1. Find a conversation you haven't opened since Bento started.
2. Open it in Bento.

**Pass when:** It shows its real recent history with per-message senders, not just the one-line preview.

### GM-14: Archive (**write**)
**Action:** archive

1. Archive your self-conversation from Bento.
2. Then text yourself again.

**Pass when:** It moves to Archived in Google Messages; the new text brings it back to the inbox in both.

### GM-15: Mark as unread and read (**write**)
**Action:** mark_read

1. Mark your self-conversation unread from Bento, then mark it read.

**Pass when:** Google Messages shows it unread, then read, within a minute each.

### GM-16: RCS and SMS both handled
**Action:** read

1. Open one RCS conversation and one SMS/MMS conversation in Bento.

**Pass when:** Both show their messages correctly; controls that only work on RCS (reactions, replies) are greyed out on SMS with a reason.

### GM-17: A failed send says so (**write**)
**Action:** reply

1. Send to yourself while Google Messages can't take it (for example, with the phone offline or the tab closed long enough to time out).

**Pass when:** Bento marks the message Not sent with Retry, Edit and Dismiss; nothing claims it sent. If you never pressed Send, Google Messages' box is empty again.

### GM-18: Survives an extension reload
**Action:** read

1. Reload the Bento extension, then keep using Bento and Google Messages.

**Pass when:** New texts keep arriving, sends work, and nothing is duplicated.

## Edge cases (weight 1)

### GM-19: Older history
**Action:** read

1. In a long conversation in Bento, scroll up past the loaded messages.

**Pass when:** Older messages load in order, with no gaps or repeats.

### GM-20: Open in Google Messages
**Action:** trust

1. In a Bento thread, use Open in Google Messages.

**Pass when:** Your existing messages.google.com tab switches to that exact conversation; no second tab opens.

### GM-21: Controls are honest
**Action:** trust

1. Hover every toolbar button on a Google Messages thread.

**Pass when:** Every control either works or is greyed out with a reason Google Messages has no such thing (labels, folders, mute where unsupported).

### GM-22: Spam and blocked
**Action:** read

1. Compare Bento's Spam view with Google Messages' Spam & blocked.

**Pass when:** Spam conversations show only in Spam, never in the inbox; blocked numbers don't surface.

### GM-23: Phone numbers and text never logged
**Action:** trust

1. After a session, read Bento's server log and the extension's diagnostics.

**Pass when:** No message text and no phone numbers appear anywhere; diagnostics are counts and codes only.

### GM-24: Media and attachments shown honestly
**Action:** open_attachments

1. Open a conversation with a photo, a voice message and a link.

**Pass when:** Each shows as a clear placeholder (image, voice, link) in the right place; nothing broken or blank.

### GM-25: Delete a conversation (**write**)
**Action:** delete

1. Get the owner's OK for this run first; without it, mark the case n/a. Use a throwaway conversation.
2. Delete it from Bento.

**Pass when:** Bento asks first; after you confirm, it's gone from Google Messages.
