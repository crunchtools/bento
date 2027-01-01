# Gmail: 2027-01-01

- Bento: 0.9.0, live build 942bc90 (commit as named by Josui Prime; the app reports only the version)
- Extension: 0.9.0, installed and served versions match, connected
- Runner: Dolza 2 - Max, through Claude in Chrome
- Script: docs/manual-qa/FRAMEWORK.md at 2d56578
- Second sender: the owner's own second Gmail account, standing in for the test contact
- Status: complete, baseline run
- Basic: 6 of 10 pass, 3 fail (B1, B3, B7), 1 blocked (B5). Not Basic-supported on this build

| Case | Result | Evidence |
|---|---|---|
| B1 | fail | Step 1, self-sent: once, unread, right sender and time, but shown 64 to 84 s after sending (limit 60 s). Step 2, from the second account: pass, 28 s, once, unread. Step 3, into a conversation archived in Bento: Gmail returned it to the inbox unread; Bento filed the new message under Archived and it reached Bento's inbox only 7.5 to 12 min after sending. A later ordinary message from the second account took about 93 to 137 s |
| B2 | pass | read, unread, read: each showed in Bento within 1 s and in Gmail on a list refresh 10 to 15 s later, both with the conversation closed and with it open in Gmail. Gmail's own open tab does not redraw until refreshed |
| B3 | fail | Step 1 pass: a one-to-one and a group conversation each archived and came back, matched in Gmail on refresh about 10 s later. Step 2, Trash then Move to Inbox: pass, nothing left in either Trash. Step 2, deleted again and then written to from the second account: Gmail put the new message in the inbox unread; Bento filed it in Trash and it was first seen in Bento's inbox 10 min 18 s after sending. The conversation's older message was still in Gmail's Trash afterwards, so this way back does leave something in Trash |
| B4 | pass | with the conversation open, a label added then removed, from the inbox and again from search results: showed and cleared on the open conversation within about 2 s and, when added, on its list row; toasts read "Labeled" and "Removed label"; each change seen in Gmail on refresh about 10 s later |
| B5 | blocked | Step 1 BLOCKED: needs a test contact the owner has never written to. Step 2, new message to the owner's second account: pass, went to that address only, once in Bento and Gmail. Step 3, new message to both of the owner's accounts: pass, once in each account in Gmail and once per account in Bento, within about 90 s |
| B6 | pass | in a group conversation of the owner's two accounts: Reply went to the sender only, Reply all to everyone else in the group (one address, so a larger group is not proven), each landed once, in order, in the same thread in Bento and both Gmail accounts; Forward to the owner's own address landed once with the original's text and did not reach the other account |
| B7 | fail | on a one-to-one message from the second account, using the approved exception "B7's 'change' passes when it's done within Bento's undo window, before the reaction is sent" (Scott, 2026-12-31): the change within about 1 s left only the second emoji in Bento, but nothing reached either Gmail account. Repeated with one plain reaction: Bento took it back after 9 s with "Couldn't apply 1 action" and Gmail showed nothing. Group messages not tried |
| B8 | pass | a picture and a text file sent from the second account: each listed once by name in Bento; the picture opened in a new tab at its right size; the file opened in a new tab and its served content matched (the tab itself could not be photographed); Gmail shows the same two attachments |
| B9 | pass | exact five-word phrase from a 2012 note the owner sent to themselves, chosen by the runner rather than named by the owner: 0 results from Bento's own store, then "Gmail, 1 found" after 24 s; it opened, and a reply to the owner's own address landed once in the same thread in Bento and Gmail. The same search reported that Google Messages and Slack could not be searched; not a Gmail result |
| B10 | pass | tried from both of the owner's accounts: each opened that exact conversation, in the right account, in one new tab |

Cleanup: the test label was removed. One throwaway test message from B3 is still in Gmail's Trash, left as
evidence. The other test messages remain in the owner's two accounts, and the 2012 note from B9 is back in the
inbox because of the reply.
