# Manual QA run: Messenger, 2027-01-01 (run 3)

- Bento: 0.9.0 as reported by the live server; build 13fe23b as named by Josui Prime (the server doesn't report a commit, so the commit was not checked independently). B3 step 2 and B5 step 1 ran later, on build 7a643b8, also as named by Josui Prime. Every other step ran on 13fe23b.
- Extension: 0.9.0 installed and connected, as reported by Bento. I did not reload it.
- Run by: Dolza 1 - Max, through Claude in Chrome, 02:28 to 02:56 local time, then 06:22 to 06:25 for the last two steps
- Script: the single script, 13fe23b, plus the Messenger exception for B3 step 2 and B5 step 1 added to the seat copy on 2027-01-01
- Conversations used: every send went to the owner's own self-chat. Other conversations were only read, to find a phrase for B9; one was opened in Messenger.
- Stand-ins: the owner has one Messenger account in use, so self-chat messages stand in for the contact's, and the group steps ran in the self-chat. A real group and a real second person were not exercised.

**Result: 9 pass, 1 fail (B9). Basic 9/10, so Messenger is not Basic-supported on this run.**

B3 and B5 pass under the exception quoted below. Nothing was deleted, so deleting, restoring from Trash and a new message after a delete were not exercised, and neither was starting a conversation with someone never written to.

| Case | Result | Evidence |
|---|---|---|
| B1 | pass | Each message arrived once, unread, in the right conversation |
| B2 | pass | Read and unread matched on both sides, conversation open and closed |
| B3 | pass (exception) | Archive and back work; Bento warns before a delete, and cancelling left the chat alone |
| B4 | pass | Label added and removed from the inbox and from search results |
| B5 | pass (exception) | Each Compose send arrived once, all to the self-chat |
| B6 | pass | Reply, normal message and forward each landed once; line breaks kept |
| B7 | pass | Only the changed emoji remained on both sides |
| B8 | pass | Picture and file each shown once and opened |
| B9 | fail | Bento shows Messenger as searched but doesn't list a message Messenger finds |
| B10 | pass | Opened the exact conversation in the right account |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1 message to yourself | PASS | In Bento within 20 s: once, unread, right conversation and sender |
| B1.2 message standing in for the contact | PASS | In Bento within 25 s: once, unread |
| B1.3 message into the archived conversation | PASS | Timed: stored in under 2 s, shown unread in the inbox at 19 s. An earlier untimed try was not in the inbox after about 50 s and may have missed the one-minute limit; Messenger was on its Archived page for that one |
| B2.1 read, unread, read | PASS | Bento changed at once, Messenger within 20 s, with the conversation open there and with it closed |
| B3.1 one-to-one archive and back | PASS | Left the inbox on both sides, was archived on both sides, and came back on both sides within 30 s |
| B3.1 group archive and back | PASS (stand-in) | Same conversation; no group can be formed from the owner's accounts |
| B3.2 delete, restore, delete, new message | PASS (exception), on 7a643b8 | Delete chat asked first and said "This can't be undone." Cancelled; the chat was still there on both sides |
| B4.1 label and unlabel | PASS | From the inbox and from search results: chip and row updated at once, toasts right, survived a reload |
| B5.1 new message to someone never written to | PASS (exception), on 7a643b8 | Sent from Compose to the existing self-chat; arrived once on both sides within 30 s |
| B5.2 new message to an existing conversation | PASS | Arrived once on both sides within 30 s |
| B5.3 new group | PASS (stand-in) | Sent to the self-chat; arrived once on both sides. Sending to several people was not exercised |
| B6.1 Reply | PASS | Quoted the right older message, once, on both sides |
| B6.2 Reply all | PASS (stand-in) | Normal message, once, on both sides |
| B6.3 Forward | PASS | Landed once with the original's text and its line breaks. Source and destination were both the self-chat |
| B7.1 react, then change it | PASS | First emoji reached Messenger within 20 s; after the change only the new one showed on both sides |
| B8.1 picture | PASS | Shown once, opened at full size |
| B8.1 file | PASS | Shown once by name. Clicking it opened a new tab, which my tools could not view; the file Bento serves matches what was sent, byte for byte |
| B9.1 search for an old phrase | FAIL | See below |
| B10.1 Open in Messenger | PASS | Opened the exact conversation in the right account, in one new tab |

## The B9 failure

- The phrase came from a year-old group message shown in Messenger's own search results. That conversation was not opened first.
- First search from the inbox list: "Couldn't search Messenger: its tab didn't answer." After clicking the tab as told, the second search showed Messenger as searched, with no Messenger result.
- An earlier phrase, three months old, also gave nothing. It appeared on a later search, but only after I had opened that conversation in Messenger, so it is not counted as found by search.
- Likely cause, read in a nearby checkout (50f963e), not in the live build: the driver types the phrase and reads links inside an element labelled "Search results". On the live page, typing only suggests people; message hits appear after choosing "Search messages for", and no element has that label before or after.

## Exceptions used

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)

- B3 step 2, B5 step 1: "No deletes (Scott, 2027-01-01). B3 step 2 passes when Bento asks first and says the delete cannot be undone; the runner then cancels. B5 step 1 uses Compose to the owner's existing self-conversation as the new-conversation target." (Scott, 2027-01-01)

## Other findings

1. Searching with a conversation open seems to do nothing: the results load underneath, and show only after going back.
2. Reacting still scrolls the open conversation to its first message (also in the first run).
3. The open inbox list still doesn't move a conversation up when a new message arrives (also in the first run, and again on 7a643b8).
4. Nine conversations sit in Bento's inbox showing "2 matched messages" or similar instead of a real message. That is the text of Messenger's own search results, so they most likely came from my searches in Messenger during B9. Seen on 7a643b8; I left them as they are.
5. After the B5 step 1 send, Messenger's search panel was open in my Messenger tab. I had not opened it. Seen once, on 7a643b8.

## State left behind

- The self-chat is in the inbox with no label; the last test message may still show as unread in Bento. It holds this run's test messages, a picture and a small text file.
- The nine "matched messages" rows are still in Bento's inbox.
- Up to three tabs from the first session (Bento and two Messenger) may still be open; that browser session ended before they could be closed. The tabs from the last two steps are closed.
