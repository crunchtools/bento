# Manual QA: Messenger

25 cases, most important first. Read the [README](README.md) first: it covers when to run this, the safety rules and how to report.

Cases marked **write** send something or change something in the account.

## Before you start

- Run every write case in your self-chat, the Messenger chat with yourself, unless the case says otherwise.
- The self-chat can't be muted or reported, so MSG-M21 and MSG-M25 need another chat. MSG-M21 uses one the owner has agreed to.
- MSG-M24 (delete) and MSG-M25 (report spam) can't be undone. Run them last.

## Core (weight 5): every day, data at stake

### MSG-M01: A new message arrives in an existing chat

1. Have someone message you in a chat you already have (or message yourself from your phone).
2. Watch Bento's inbox without opening the chat.

**Pass when:** Within a minute the chat jumps to the top of Bento with the right time, shows unread, and the new message is in the thread when you open it.

### MSG-M02: Send a message in an existing chat (**write**)

1. Open your self-chat in Bento.
2. Type a message and press Send.

**Pass when:** It posts once in Messenger, in that chat, and Bento's Sending bubble turns into the real message.

### MSG-M03: Start a new conversation from scratch (**write**)

1. Press Compose in Bento and choose Facebook Messenger.
2. Pick a person (yourself), type a message, send.

**Pass when:** Messenger opens or reuses that chat and the message posts once; Bento shows it in that chat, not as an email draft.

### MSG-M04: Reply directly to a specific message (**write**)

1. In your self-chat, hover a message in Bento and use Reply.
2. Type and send.

**Pass when:** Messenger shows it as a reply quoting that exact message, posted once in the right chat.

### MSG-M05: Like a message (**write**)

1. In your self-chat, hover a message in Bento and react with a heart.

**Pass when:** The heart shows on that message in Messenger within seconds, and in Bento at once.

### MSG-M06: Unlike a message (**write**)

1. Click your own heart under the message in Bento.

**Pass when:** The heart disappears in Bento at once and in Messenger within seconds.

### MSG-M07: A message to yourself lands in the inbox (**write**)

1. Send yourself a message in Messenger (your self-chat).

**Pass when:** It appears in Bento's inbox once, in your self-chat, within a minute. This is the QA path, so it must always work.

### MSG-M08: Nothing misfiled, nothing duplicated

1. Switch quickly between many chats in Messenger for 30 minutes.
2. Check Bento's misfiled counter and a busy thread.

**Pass when:** Every message sits in its own chat, nothing repeats, and the misfiled counter, if the build shows one, stays at 0.

### MSG-M09: Unread matches Messenger

1. Find an unread chat, check Bento.
2. Read it in Messenger, wait a minute, check Bento again.

**Pass when:** Bento shows it unread, then read once you've read it in Messenger.

### MSG-M10: Group chats show who said what

1. Open a group chat in Bento.

**Pass when:** Each message shows the member who sent it, and the title is the group's name.

## Important (weight 3)

### MSG-M11: Change your reaction (**write**)

1. In your self-chat, react with a heart, then pick a thumbs-up on the same message.

**Pass when:** Messenger keeps one reaction per person, so only the thumbs-up remains, in both Messenger and Bento.

### MSG-M12: See other people's reactions

1. Have someone react to one of your messages (or find one).

**Pass when:** The reaction and its count show under that message in Bento.

### MSG-M13: Mark a chat unread (**write**)

1. In Bento, mark your self-chat as unread.

**Pass when:** Messenger shows it unread within a minute.

### MSG-M14: Archive a chat (**write**)

1. Archive your self-chat in Bento.
2. Then send yourself a message.

**Pass when:** It leaves Messenger's Chats list; the new message brings it back to the top in both.

### MSG-M15: The chat list is complete, in order, with real times

1. Compare Bento's Messenger chats with messenger.com, newest first.

**Pass when:** Every recent chat appears once, newest first, with Messenger's times; no batch of chats shares one placeholder date.

### MSG-M16: Chats you never opened show real messages

1. Pick a chat you haven't opened lately and open it in Bento after Bento has had an hour.

**Pass when:** It shows the real conversation and who's in it, not just the one-line preview.

### MSG-M17: Scroll back through older history

1. Open a long chat in Bento and load older messages.

**Pass when:** History goes back months with no gaps.

### MSG-M18: Open in Messenger

1. In a Bento thread, use Open in Messenger.

**Pass when:** messenger.com opens on that exact chat.

### MSG-M19: A failed send says so (**write**)

1. Send to your self-chat while Messenger can't take it (for example, with the Messenger tab closed long enough to time out).

**Pass when:** Bento shows the message as failed with Retry, never a Sending bubble that spins forever.

### MSG-M20: Survives an extension reload

1. Reload the Bento extension, then keep using Bento and Messenger.

**Pass when:** Reading and actions resume, nothing duplicates, and the Google Messages tab is left alone.

## Edge cases (weight 1)

### MSG-M21: Mute and unmute (**write**)

1. Pick a chat the owner has agreed to use, and note whether it is muted now.
2. Mute it in Bento, then unmute it.
3. Put it back the way you found it.

**Pass when:** Messenger shows it muted, then unmuted. Your self-chat can't be muted, so Bento greys Mute out there with a reason.

### MSG-M22: Message requests stay separate

1. Open Requests in Bento and compare with messenger.com/requests.

**Pass when:** Requests show there and nowhere else.

### MSG-M23: Controls are honest

1. Hover every toolbar button on a Messenger thread.

**Pass when:** Each control works or is greyed out with a specific reason; nothing does nothing.

### MSG-M24: Delete a chat (**write**)

1. Get the owner's OK for this run first; without it, mark the case n/a. Use a throwaway chat.
2. Delete that chat in Bento.

**Pass when:** Bento asks first; after you confirm, it's gone from Messenger.

### MSG-M25: Report spam (**write**)

1. Get the owner's OK for this run first; without it, mark the case n/a. Use an encrypted throwaway chat whose other member has agreed to it.
2. Use Report spam on it.
3. On an unencrypted chat, look at the Report spam control but don't use it.

**Pass when:** Messenger records the report; on unencrypted chats it's greyed out with the reason.
