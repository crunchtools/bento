- Build: mixed
- Extension: 0.9.0
- Run by: Dolza 1 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 13fe23b | Copied from run 3, not re-run. Each message arrived once, unread, in the right conversation |
| B2 | pass | 13fe23b | Copied from run 3, not re-run. Read and unread matched on both sides, conversation open and closed |
| B3 | pass | 13fe23b, 7a643b8 | Copied from run 3, not re-run. By exception; step 2 on 7a643b8. Archive and back work; Bento warns before a delete, and cancelling left the chat alone |
| B4 | pass | 13fe23b | Copied from run 3, not re-run. By exception. Label added and removed from the inbox and from search results |
| B5 | pass | 13fe23b, 7a643b8 | Copied from run 3, not re-run. By exception; step 1 on 7a643b8. Each Compose send arrived once, all to the self-chat |
| B6 | pass | 13fe23b | Copied from run 3, not re-run. Reply, normal message and forward each landed once; line breaks kept |
| B7 | pass | 13fe23b | Copied from run 3, not re-run. Only the changed emoji remained on both sides |
| B8 | pass | 13fe23b | Copied from run 3, not re-run. Picture and file each shown once and opened |
| B9 | pass | e3f0ad6 | Stand-in for the reply, not yet an approved exception. Exact three-word phrase, not held before; Bento brought the June 2026 message back and opened it with the reply box ready; the reply itself went to the self-chat and landed once |
| B10 | pass | 13fe23b | Copied from run 3, not re-run. Opened the exact conversation in the right account |

## Run details

- Build: B9 was re-run on e3f0ad6, read from the live checkout. The other nine rows are copied from run 3 and were not re-run: they ran on 13fe23b, except B3 step 2 and B5 step 1, which ran on 7a643b8.
- Extension: 0.9.0. The version number doesn't show which build Chrome runs, so it was checked in the page: search-mode.js, which is new in this build, was running in a freshly loaded Messenger tab, and the search's log line had its new fields.
- Run by: Dolza 1 - Max, through Claude in Chrome. First try 07:08 to 07:15 local time, B9 again 09:03 to 09:08.
- Script: the single script (docs/manual-qa/FRAMEWORK.md)
- One test message was sent, to the owner's self-chat. Nothing was deleted.

**Result: 10 pass (9 copied from run 3, B9 fresh). B9's reply was sent in the self-chat, not in the chat the search found; that stand-in is not yet an approved exception, so Josui Prime or Scott should confirm 10/10.**

The step-by-step evidence and stand-ins for the nine copied rows are in run 3. Run 3's table showed B4 as a plain pass; it is marked here because run 3 lists the B4 exception as used.

## B9 in detail

| Search in Bento | Messenger tab | What came back from Messenger |
|---|---|---|
| A three-word phrase | hidden | 1 found: a message from 2026-06-05. Bento held no copy before, and its own history of that chat starts 2026-12-26 |
| A six-word phrase | hidden | 5 chats listed with links, "not checked": Messenger shows only "N matched messages" for each |
| Two single words | hidden | 1 found each, from 2026-01-01 and 2026-03-20; for the first, 3 more chats "not checked" |

- Opening: the June message is drawn in its chat, and the reply box is there and enabled. Nothing was typed there, as it is a group of real people.
- Replying: the self-chat has no message older than Bento's window to search for, so the reply was sent there separately. It showed once in Messenger and was stored in Bento.
- The searches changed nothing else: the same number of chats in the inbox (316), and no "N matched messages" text stored.

## Why it failed before

- On a6c7d68 Bento looked for Messenger's "Search messages for" suggestion before it was drawn.
- On ad8e2bc it clicked the suggestion, but Messenger opens its results in an animation frame, and Chrome runs none in a hidden tab. Bento's Messenger tab is normally hidden. Measured in a hidden tab: the results open in about 0.1 s with frames run by a timer, and never without.
- One try at 08:58 local time failed too, but doesn't count: Chrome was still running the old extension. The reload request had been lost.

## Exceptions used (in the copied rows)

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)
- B3 step 2, B5 step 1: "No deletes (Scott, 2027-01-01). B3 step 2 passes when Bento asks first and says the delete cannot be undone; the runner then cancels. B5 step 1 uses Compose to the owner's existing self-conversation as the new-conversation target." (Scott, 2027-01-01)

## Other findings

1. Fixed: Bento stored Messenger's search results as if they were the chat list. The damaged chats were repaired when ad8e2bc started, and none is left.
2. A chat with several matches can't be brought back, only linked, and common phrases often have several. Messenger shows no text for those.
3. In a group, a found message shows the group's name as its sender, because Messenger's results don't say who wrote it.
4. An extension reload asked for right after a server restart can be lost: it goes only to the first tab that checks in.

## State left behind

- Three old messages found by these searches are now stored in Bento, in their own chats.
- The test message "Bento run4 B9 reply after search" is in the self-chat.
- All of my tabs are closed.
