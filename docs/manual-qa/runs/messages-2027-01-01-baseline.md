# Manual QA run: Google Messages, 2027-01-01 (baseline)

- Bento: 0.9.0 as reported by the live server; build 942bc90 as named by Josui Prime (the server doesn't report a commit, so the commit was not checked independently)
- Extension: 0.9.0 as named by Josui Prime; not confirmed, because Bento's pages don't show it. I did not reload the extension.
- Run by: Dolza 1 - Max, through Claude in Chrome, 2026-12-31 23:56 to 2027-01-01 00:16 local time
- Script: the single script, 2d56578
- Conversations used: the owner's own self-chat only. Nothing was sent to anyone else.
- **Platform side not seen.** The owner's one Google Messages tab is outside the tab group this session can reach, and a second tab is not allowed. A step that worked in Bento is therefore BLOCKED, not PASS. "Nothing held or failed" below means Bento's own action record, not a look at Google Messages.

**Result: 0 pass, 3 fail, 7 blocked. Basic 0/10 on this run.**

A case is a pass only when every step passed on both sides. A case with a failed step is a fail even if other steps are blocked.

| Case | Result | Evidence |
|---|---|---|
| B1 | blocked | Self-sent message arrived correctly in Bento; platform side not seen; two steps need a test contact |
| B2 | blocked | Read and unread work in Bento; platform side not seen |
| B3 | blocked | One-to-one archive, delete and restore work in Bento; platform side not seen; group and contact steps not run |
| B4 | fail | Labelling a conversation ticked in the list fails every time |
| B5 | blocked | Needs the owner's number, and a test contact |
| B6 | fail | A reply arrives in Bento without its quote; forward needs the owner's number |
| B7 | blocked | Add and change work in Bento on the owner's own message; platform side not seen; needs a message from a test contact |
| B8 | blocked | Needs a picture and a file from a test contact |
| B9 | fail | Bento's search of Google Messages failed both times |
| B10 | blocked | Bento said it was opening the conversation; platform side not seen |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1 message to yourself | BLOCKED: platform side not seen | Sent from Bento's reply box. In Bento within a minute: once, unread, right conversation, sender and time. The conversation was in Bento's Trash and came back to the inbox by itself |
| B1.2 message from the contact | BLOCKED | Needs a test contact |
| B1.3 contact writes into an archived or part-deleted conversation | BLOCKED | Needs a test contact. Seen by chance: a real group text arrived during the run in a conversation listed outside the inbox, and it came into the inbox unread |
| B2.1 read, unread, read | BLOCKED: platform side not seen | Each change showed in Bento at once; nothing held or failed. Whether the conversation was open in Google Messages could not be controlled |
| B3.1 one-to-one archive and back | BLOCKED: platform side not seen | Left the inbox, appeared in Archived, came back with Move to Inbox; nothing held or failed |
| B3.1 group archive and back | BLOCKED | Needs a group of owner + test contact |
| B3.2 delete and restore | BLOCKED: platform side not seen | Went to Trash (Bento says it archives in Google Messages) and came back with Move to Inbox, leaving nothing in Trash |
| B3.2 delete again, contact sends into it | BLOCKED | Needs a test contact |
| B4.1 label and unlabel, conversation open | works | Added from the inbox and removed from search results. Chip and list row updated at once, toasts said "Labeled" and "Removed label", and the label survived a reload |
| B4.1 label from the row's own Labels link | works | Label added at once |
| B4.1 label with the row ticked | FAIL | "Couldn't update those labels — restored." Three tries out of three: two from search results, one from the inbox. The two tries with the network log on each sent eight requests to conversation "undefined", all answered 404. Josui Prime says this is a known bug, fixed but held out of this build |
| B5.1 new message to someone never written to | BLOCKED | Needs a test contact |
| B5.2 new message to an existing conversation | BLOCKED | Needs the owner's number. The self-chat isn't offered in To, which Josui Prime says is by design |
| B5.3 new group | BLOCKED | Needs a test contact |
| B6.1 Reply | FAIL | Run in the self-chat, not a group. The "Replying to" bar named the right older message, and the reply landed once, but Bento shows no quote on it and has none stored. Not known whether Google Messages shows the quote |
| B6.2 Reply all | BLOCKED | Needs a group with a test contact. In the self-chat, a normal message landed once in Bento |
| B6.3 Forward | BLOCKED | Needs the owner's number |
| B7.1 react, then change it | BLOCKED | Needs a message from a test contact, and platform side not seen. On the owner's own message, Bento showed the first emoji and then only the changed one; nothing held or failed |
| B8.1 picture and file | BLOCKED | Needs both sent by a test contact |
| B9.1 search for an old phrase | FAIL | Two searches, two failures: "Couldn't search Google Messages: the search didn't work on its page. Reload that tab and search again." Google Messages can't be searched, whatever the phrase. The step also needs a phrase named by the owner |
| B10.1 Open in Google Messages | BLOCKED: platform side not seen | Bento said "Opening it in your Google Messages tab." No new tab appeared in this session's group |

## Exceptions used

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)

## Other findings

1. A received text can disappear from Bento once the owner replies. Seen in two group conversations: the incoming text showed in the list, then the owner's reply replaced it, and the incoming text was no longer among the conversation's latest messages. In the first group it was still missing at 00:16, about 13 minutes after it arrived. Bento may pick these up later, when it next reads the conversation; that was not seen.
2. The failed-search message tells the owner to reload the Google Messages tab, which the one-tab rule forbids.
3. The unread count beside the SMS Inbox stayed at 1 for over a minute after the only unread conversation was read. Refresh cleared it.
4. For a few minutes the self-chat's list row said "Jan 1" for a message sent Dec 31 at 11:59 PM. The open conversation had the right time.
5. Reacting scrolls the open conversation back to its first message, as on Messenger.
6. A ticked row under the pointer is white text on yellow and can't be read.
7. The SMS "Archived" folder also lists conversations that are in the inbox, as on Messenger.

## State left behind

- The self-chat was in Bento's Trash before the run. It is now in the inbox, read, with no label.
- Three test messages remain in the self-chat, one with a reaction.
- An unsent message from an earlier QA run was already in the self-chat and was left alone.
- B10 asked the owner's Google Messages tab to switch to the self-chat at about 00:13, while the owner was sending texts.
