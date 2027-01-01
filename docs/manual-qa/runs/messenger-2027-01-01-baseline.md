# Manual QA run: Messenger, 2027-01-01 (baseline)

- Bento: 0.9.0 as reported by the live server; build 942bc90 as named by Josui Prime (the server doesn't report a commit, so the commit was not checked independently)
- Extension: version not confirmed; Bento's pages don't show it. I did not reload the extension.
- Run by: Dolza 1 - Max, through Claude in Chrome, 2026-12-31 23:38 to 23:55 local time
- Script: the single script, 2d56578
- Conversations used: the owner's own self-chat only. Nothing was sent to anyone else.

**Result: 3 pass, 2 fail, 5 blocked. Basic 3/10, so Messenger is not Basic-supported on this run.**

A case is a pass only when every step passed. A case with a failed step is a fail even if other steps are blocked.

| Case | Result | Evidence |
|---|---|---|
| B1 | blocked | Self-sent message arrived; the two contact steps need a test contact |
| B2 | pass | Read and unread matched on both sides, conversation open and closed |
| B3 | blocked | One-to-one archive and unarchive work; group and delete steps could not be run |
| B4 | pass | Label added and removed from the inbox and from search results |
| B5 | blocked | Send to an existing conversation works; new person and new group need a test contact |
| B6 | fail | Forward lost its line breaks; group steps need a test contact |
| B7 | blocked | Add and change work on the owner's own message; needs a message from a test contact |
| B8 | fail | A file can't be opened or downloaded from Bento; the picture is fine |
| B9 | blocked | Needs a phrase named by the owner |
| B10 | pass | Opened the exact conversation in the right account |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1 message to yourself | PASS | In Bento about 20 s after sending: once, unread, right conversation, sender and time |
| B1.2 message from the contact | BLOCKED | Needs a test contact |
| B1.3 contact writes into an archived or part-deleted conversation | BLOCKED | Needs a test contact |
| B2.1 read, unread, read | PASS | Bento changed at once. Messenger followed within 10 to 20 s, with the conversation open there and with it closed |
| B3.1 one-to-one archive and back | PASS | Left the inbox on both sides, appeared in Messenger's archive, and came back on both sides within 30 s |
| B3.1 group archive and back | BLOCKED | Needs a group of owner + test contact |
| B3.2 delete, restore, delete, new message | BLOCKED | Needs a throwaway conversation, a test contact and the owner's OK. Bento's Messenger delete uses Messenger's own "Delete chat", which can't be undone |
| B4.1 label and unlabel | PASS | Chip and list row updated at once, toasts said "Labeled" and "Removed label", and the label survived a reload |
| B5.1 new message to someone never written to | BLOCKED | Needs a test contact |
| B5.2 new message to an existing conversation | PASS | Arrived once on both sides in about 20 s |
| B5.3 new group | BLOCKED | Needs a test contact |
| B6.1 Reply in the group | BLOCKED | Needs a group with a test contact. In the self-chat, the reply quoted the right (older) message and landed once on both sides |
| B6.2 Reply all in the group | BLOCKED | Needs a group with a test contact. In the self-chat, a normal message landed once on both sides |
| B6.3 Forward | FAIL | Landed once in the picked conversation with the original's words, but the line breaks were gone, so the header and the text ran together on both sides. Source and destination were both the self-chat; forwarding to a different conversation was not tested |
| B7.1 react, then change it | BLOCKED | Needs a message from a test contact. On the owner's own message, the first emoji reached Messenger within 20 s, and after the change only the new one remained on both sides |
| B8.1 picture | BLOCKED | Needs one sent by a test contact. A picture already in the self-chat shows once and opens from Bento |
| B8.1 file | FAIL | Checked with a file already in the self-chat. Its card is titled "File", with the name only in the line above. Clicking it opens the conversation in Messenger; nothing opens or downloads |
| B9.1 search for an old phrase | BLOCKED | Needs the owner to name an exact phrase from a Messenger message older than Bento's stored window |
| B10.1 Open in Messenger | PASS | Opened the exact conversation in the right account, in one new tab |

## Exceptions used

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)

## Other findings

1. The open All inboxes list doesn't re-sort when an existing conversation gets a new message. The row's time and text update, but it stays below older rows until the list is reopened.
2. The Messenger account's "Archived" folder lists every Messenger conversation, including ones still in the inbox, and a conversation opened from there has no Move to Inbox. The top-level Archived view is correct.
3. After an archive had already happened in Messenger, Bento still said "Waiting for Messenger: archiving this. Messenger row not rendered". It cleared within about a minute.
4. Reacting to a message scrolls the open conversation back to its first message. Seen both times.

## State left behind

- The self-chat is in the inbox, read, with no label.
- Five test messages remain in the self-chat, one with a reaction. They were not unsent, because unsend is not part of Basic.
