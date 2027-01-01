# Manual QA: Slack

The Slack scripts for the Basic and Enhanced QA cases. The bar, how a run is
done, and scoring live in [FRAMEWORK.md](FRAMEWORK.md); read it and the [README](README.md) first.

## Before you start

- Every write case goes to your own Slack conversation only.
- Delete (E6) and Report spam (E11) can't be undone — get the owner's OK, and run them last.
- Reload the Bento extension so Chrome runs the build under test, and note both versions.

## Basic

### B1: A new message arrives

1. Have a new message arrive in a conversation (send yourself one).
2. Have someone else send you one too, in a conversation that was archived or partly deleted in Bento before. Self-sent mail alone doesn't prove arrival.

**Pass when:** within a minute it appears once in Bento's inbox under the right conversation, unread, with the right sender and time, matching Slack.

### B2: Read/unread (**write**)

1. Mark a conversation read in Bento, then mark it unread again.

**Pass when:** each change shows in Bento at once and in Slack within seconds.

### B3: Archive/unarchive (**write**)

1. Archive your own self-DM in Bento, then bring it back.
2. Archive a channel in Bento (read-only check: it must stay Bento-local).

**Pass when:** the DM leaves the inbox and returns in Bento, and in Slack it leaves the sidebar on archive
(conversations.close) and reappears on unarchive (conversations.open); the channel leaves Bento's inbox but is
**never left** in Slack (a channel is never closed). Write cases go to your own self-DM only.

### B4: Label/unlabel (**write**)

1. Add a label to a conversation in Bento, then remove it (Bento's own labels where Slack has none).

**Pass when:** the label appears then clears in Bento; where Slack has labels, the change shows there too.

### B5: New message from scratch (**write**)

1. Start a new message in Bento, pick a conversation you already have, write a body, and send.
2. Start another to a person you have never DMed in this workspace who agreed to the test (Scott names one), and send.

**Pass when:** it sends to exactly that conversation and arrives once in Bento and in Slack.

### B6: Reply, Reply all, and Bento forward (**write**)

1. Reply (one message, one person): on Gmail use Reply; on a chat platform quote-reply (a thread reply on Slack).
2. Reply all: on Gmail use Reply all; on a chat platform send a normal message into the conversation, which already reaches everyone.
3. Bento forward: forward a message to another conversation from Bento's Forward.

**Pass when:** each send lands once in the right conversation in Bento and in Slack, the forward carrying the original's text as a new message Bento sent.

### B7: React (add, change) (**write**)

1. React to a message in Bento, then change it to a different emoji.

**Pass when:** the reaction appears, then changes, on that message in Bento at once and in Slack within seconds.

### B8: Open an attachment (**write**)

1. Send yourself a message with an attachment, and open it in Bento.

**Pass when:** Bento shows the attachment by name and opens or downloads it; Slack shows the same attachment.

### B9: Search for a phrase

1. Search Bento for an exact multi-word phrase from a Slack message older than Bento's stored window (14-90 days).

**Pass when:** Bento passes the phrase to Slack, brings that older message back, and you can open it and reply.

### B10: Open in the platform

1. On a conversation in Bento, use Open in Slack.

**Pass when:** Slack opens that exact conversation, in the right account.

## Enhanced

### E1: Send an attachment (**write**)

1. Compose or reply in Bento, attach a file, and send to yourself.

**Pass when:** the message arrives with the attachment in Bento and in Slack; or Bento greys attachment-send with a reason where Slack can't.

### E2: Platform forward (**write**)

1. Forward a message to yourself using Slack's own forward, offered from Bento.

**Pass when:** it arrives once with what Slack's forward adds (attachments, the forwarded header or label); or Bento greys platform forward with a reason where it doesn't offer it.

### E3: See who reacted (hover a reaction)

1. On a message that carries a reaction (react to a test message, or have a second account react), hover the reaction in Bento — long-press on touch.

**Pass when:** Bento shows who reacted — the names behind that reaction — on hover/long-press, matching the platform; where the platform doesn't expose who reacted, Bento shows no names and the case is n/a with that reason.

### E4: Star/unstar (Gmail) (**write**)

1. Star a conversation in Bento, then unstar it.

**Pass when:** the star appears then clears in Bento and the platform; where the platform has no stars, Bento greys it with a reason.

### E5: Save a draft (Gmail) (**write**)

1. Start a reply or message in Bento, leave without sending, and come back to it.

**Pass when:** the draft is saved and resumes with its text; where the platform has no drafts, Bento greys it with a reason.

### E6: Delete (**write**)

1. Get the owner's OK first. Delete a throwaway conversation or message in Bento.

**Pass when:** Bento asks first; after you confirm it is gone in Bento and in Slack (to Trash where Slack has one); or Bento greys Delete with a reason where Slack can't.

### E7: Unsend (**write**)

1. Send yourself a message, then unsend it from Bento.

**Pass when:** the message is withdrawn in Bento and in Slack; or Bento greys Unsend with a reason where Slack can't.

### E8: Edit a sent message (**write**)

1. Send yourself a message, then edit its text from Bento.

**Pass when:** the edited text shows in Bento and in Slack; or Bento greys Edit with a reason where Slack can't.

### E9: Mute (**write**)

1. Mute a conversation in Bento, then unmute it.

**Pass when:** the muted state shows in Bento and in Slack; or Bento greys Mute with a reason where Slack can't.

### E10: Snooze (**write**)

1. Snooze a conversation in Bento for a short time and let it return.

**Pass when:** it leaves the inbox and comes back when due in Bento (Bento-local on most platforms, native on Gmail).

### E11: Report spam (**write**)

1. Get the owner's OK first. Report a throwaway conversation as spam from Bento.

**Pass when:** Slack records the report and the conversation leaves the inbox; or Bento greys Report spam with a reason where Slack can't.

### E12: Add a second reaction (**write**)

1. React to one of your own test messages in Bento, then add a different emoji to it.

**Pass when:** both reactions show on that message in Bento and in Slack; or Bento greys a second reaction with a reason where Slack allows only one.
