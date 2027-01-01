# Slack, baseline run, 2027-01-01

- **Bento:** 0.9.0 (from its version page), vibe commit 942bc90 (as named by Josui Prime; the page doesn't show a commit)
- **Extension:** 0.9.0 (as named by Josui Prime, not read from Chrome). It was not reloaded before the run, because the live build was frozen and shared with other runs.
- **Run by:** Dolza 3 - Max, through Claude in Chrome in its own tabs, 2026-12-31 23:38 to 2027-01-01 00:00 Eastern
- **Accounts used:** the owner's own self-conversation only. No Slack test contact has been named, so steps that need a second person are BLOCKED. Where the self-conversation could stand in, the result is given as "self version".

**Basic: 2 of 10 pass, 1 fail, 7 blocked.** By step: 8 pass, 1 fail, 13 blocked.

| Case | Result | Evidence |
|---|---|---|
| B1 | BLOCKED | Step 1 passes; steps 2 and 3 need a test contact |
| B2 | BLOCKED | Read passes with the conversation closed; unread can't be judged on a self-conversation |
| B3 | BLOCKED | One-to-one archive and the Trash button pass; the group and the contact's message need a test contact |
| B4 | PASS | Added and removed from the inbox and from search results; survived a reload |
| B5 | BLOCKED | Step 2 passes; steps 1 and 3 need a test contact, and step 1 looks set to fail |
| B6 | FAIL | Reply to one message lands as an ordinary message, not a thread reply |
| B7 | BLOCKED | Needs a message from a test contact; self version works |
| B8 | BLOCKED | Needs files from a test contact; self version works |
| B9 | BLOCKED | Search and open pass; the reply needs an old message where a test reply is acceptable |
| B10 | PASS | Opened the exact conversation in the right workspace |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1 message to yourself | PASS | In the inbox once, unread, right time, within about 10 s |
| B1.2 message from the contact | BLOCKED | Needs a test contact |
| B1.3 message into an archived conversation | BLOCKED | Needs a test contact. Self version: back in the inbox unread within 30 s, gone from Archived |
| B2 mark read, conversation closed in Slack | PASS | Bento at once; Slack's open sidebar cleared within about 10 s |
| B2 mark unread, conversation closed in Slack | BLOCKED | Needs a message from a test contact. Bento showed it at once. Slack's open sidebar hadn't changed after 32 s, but showed it unread after a reload, so the change was saved. Control: Slack's own Mark unread on a self-message didn't show live in either of two Slack tabs, and did after a reload. A self-conversation can't show this step |
| B2 read and unread, conversation open in Slack | BLOCKED | Same reason. The unread change was saved in Slack but not drawn while the conversation was open |
| B3.1 archive and bring back, one-to-one | PASS | Left the inbox for Archived and came back; Slack closed it, then reopened it, each within about 10 s |
| B3.1 archive and bring back, group | BLOCKED | Needs a group with a test contact |
| B3.2 delete, then Move to Inbox from Trash | PASS | Back in the inbox, nothing left in Trash |
| B3.2 delete, then the contact sends | BLOCKED | Needs a test contact. Self version: arrived unread in the inbox within 30 s, nothing left in Trash |
| B4 label and unlabel | PASS | Label showed and cleared on the open conversation and its row; toasts "Labeled" and "Removed label". Uses the exception below |
| B5.1 to someone never written to | BLOCKED | Needs a test contact. Likely to fail: for Slack, Compose only accepts people you already have a conversation with, and says so |
| B5.2 to an existing conversation | PASS | Compose to the self-conversation arrived once in both, and the draft was cleared |
| B5.3 to a new group | BLOCKED | Needs a test contact |
| B6.1 Reply to one message | FAIL | Arrived once, but as an ordinary message in the conversation instead of a thread reply on the chosen message |
| B6.2 Reply all | BLOCKED | Needs a group with a test contact. Self version: a normal message landed once in both |
| B6.3 Bento forward to another conversation | BLOCKED | Needs a second test conversation. Self version: landed once with the original's text, plus the unrelated line under Findings |
| B7 react, then change | BLOCKED | Needs a message from a test contact. Self version: the first emoji reached Slack within 10 s; after the change only the second was left on both sides, within 13 s |
| B8 picture and file | BLOCKED | Needs files from a test contact. Self version, posted with the conversation open in Bento: shown once with picture, file and sender within about 20 s; both opened |
| B9 search and open | PASS | An exact phrase from a 29-day-old channel post came back from Slack within 2 s and opened. The phrase was picked by the tester, not named by the owner. Not shown: whether an earlier search had already stored it |
| B9 reply to the old message | BLOCKED | Reply is offered but was not sent, because the post is in a company-wide channel |
| B10 Open in Slack | PASS | Opened the exact conversation in the right workspace, in a new tab |

Exception used (B4): "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." Approved by Scott, 2027-01-01.

## Extra checks asked for

- Compose to the self-conversation: works (B5.2).
- A picture posted while the conversation is open in Bento: shown once, with its files and sender (B8, self version).

## Findings

1. Reply to one message is not a thread reply (B6.1). The Reply editor also doesn't say which message or conversation it will go to.
2. Forward adds a "Forwarded from" line that quotes the newest message in the conversation, not the one being forwarded. Forwarding one message can show the recipient the text of another.
3. Reacting to a message throws the open conversation back to its oldest message.
4. Opening a conversation, including from a search result, starts at the oldest message, not the newest or the match.
5. Until the page was reloaded, conversations with new messages kept their old place in the list, and the inbox count showed 1 with five unread rows.
6. In the old channel post, the title showed an emoji's code instead of the emoji, and a channel mention showed its id instead of its name.
7. One test message from Dec 30 is in Bento's copy of the self-conversation but not in Slack's. It may have been deleted in Slack; not traced.

## Left behind

Eight test messages in the self-conversation (one with a picture and a file, one with a reaction). No drafts, labels, archive or unread marks were left.
