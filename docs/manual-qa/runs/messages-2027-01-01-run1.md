# Google Messages: 2027-01-01, run 1

- Bento: 0.9.0. Started on a6c7d68 or later, as named by Josui Prime; on ad8e2bc from about 12:57 UTC, as named by Josui Prime and Dolza 3 - Vertex. The server went away again for under a minute at about 13:12, and no build was named for that. It doesn't report a commit. Its web-page build id was e0c03ec18c8f throughout, the same as computed from 8c48eb9
- Extension: 0.9.0, connected, one version seen at the start
- Before the 12:57 change: B2, B3, B8, the first B9 try, and B1 apart from its settled-archive check. After it: the rest
- Runner: Dolza 2 - Max, through Claude in Chrome, 12:10 to 12:27 and 12:47 to 13:15 UTC
- Script: manual-qa-FRAMEWORK.md, 11:42 UTC copy (B3 is archive only; no deletes), plus the B9 exception
- Test contact: the owner himself. Every message went to the self-conversation
- Tabs: two Messages tabs were open until the owner closed his, before 12:47. Scores for B1 to B7 and B10 come from the one-tab part; B8 ran with two
- Status: complete. B9 was re-scored on a later build, 6fe32f5; every other case stands on the builds above
- **Basic: 5 pass, 5 fail, 0 blocked (5/10; baseline 0/10)**

| Case | Result | Evidence |
|---|---|---|
| B1 | fail | one tab. Steps 1 and 2, sent from Google: in Bento about 2 s later, once, unread, right time, no duplicate. Step 3, into an archived conversation: once the archive had settled, back in both inboxes, once and unread, about 32 s after sending. Sent while the archive was still waiting in Bento: the archive ran afterwards and Google put the conversation away with the new text in it, while Bento showed it unread in the inbox |
| B2 | pass | one tab. With the conversation open in Google: unread there about 9 s after the click, read again within about 17 s. Closed: unread reached Google under a minute after the click, because Bento waits until nobody has touched the Messages tab for a minute and the runner just had; it said so. Read then took about 9 s. Bento changed at once every time |
| B3 | pass | self-conversation archived and brought back: Google said "Conversation archived" and "Conversation unarchived" within about 10 s each. The group step ran in the self-conversation, since the owner has no group of his own numbers only. An Archived list opened about 10 s after archiving did not show it until reopened; see Findings |
| B4 | fail | approved exception, labels live in Bento only (Scott, 2027-01-01). Added with the conversation open: label on the conversation and its row at once, toast "Labeled", row label kept after a reload. After that reload the open conversation showed no label and its picker had it unticked, so it could not be removed there. Removed from the search-results row: toast "Removed label", gone at once. Labelling a ticked row, which failed in the baseline, works |
| B5 | fail | Steps 1 and 2, to the owner's own number: refused, "Google Messages has that number under a name or shows a different one, so Bento can't check it; pick the person by name". By name, To offers nobody for the owner's name or "me". The refusal showed in Drafts about a minute after Send; nothing was sent. Step 3, a group: two numbers in To are refused ("That isn't a full phone number") and the picker takes one conversation |
| B6 | fail | in the self-conversation, as the owner has no group of his own numbers only. Step 1, Reply: about 3 s, once, with the right quote in Bento and in Google. Step 2, Reply all (a plain message): about 2 s, once in both. Step 3, Forward: the original's text was filled in, but it could not be sent to the owner, for the reason in B5 |
| B7 | pass | on the owner's own message standing in for the contact's: the first emoji, then changed. Bento showed the change at once and Google about 3 s later; only the changed emoji was left on the message in both |
| B8 | fail | picture: shown once and opened in a tab at its true size, 320x200. Text file: Bento showed only the word "File", with no name and nothing to open or download; Google shows its name, size and a download button |
| B9 | pass | re-scored 13:30 to 13:36 UTC on 6fe32f5, as named by Josui Prime (web-page build id 01e574b8c4a7), under the approved exception for Google Messages, which has no message search on the web. With the Messages tab open, a search for "Test from me" (a text of 2026-12-29) found the self-conversation in stored history. The strip said "Google Messages can't be searched on the web; showing stored messages" from about 2 s on and still did 30 s later, never "Couldn't search". Opened from the result; one reply, in Bento once and in Google once as Delivered, within about 25 s. A first try was refused, "Not sent: Google Messages isn't open in Chrome", because the run's Messages tab had gone; that try never went out and was dismissed, one tab was opened, and the whole case was run again. Before this build (ad8e2bc): fail, on the strip's wording only. Evidence for that: messages-2027-01-01-run1-B9-evidence.md |
| B10 | pass | with no conversation open in Google, Bento opened that exact conversation in the existing Messages tab within about 4 s; no new tab in the run's tab group |

## To file (this seat can't create Desk items: "403: admin only"; sent to Josui Prime)

1. **B8: a file in Google Messages shows in Bento only as "File".** Its name is missing and it can't be opened.
   Probe: the bubble holds `mws-file-message-part` with the label "You sent a file: <name>. Sent on ...", then `mws-file-download[data-e2e-file]` with the name, the size and a button labelled "Download file attachment".
   In messages-content.js, bentoMsgMediaLabel turns the part's tag into "File", and only `img` elements are collected for reading. Bento's stored message has empty `files` and `attachments`.
2. **Two Messages tabs: Bento can work in the one Google has switched off.** A mark-unread was settled as done in about 9 s while the live page still showed the conversation read. A send failed with "couldn't look through all of Google Messages' list", then went through on a retry once the session had moved back.
   From the code: findMessagesTab in background.js takes the first tab that answers; nothing there checks for Google's "Use Google Messages for web here?" notice. That Bento used the switched-off tab is inferred, not seen.
   Also seen with two tabs open: an older text came back as a second copy in the open conversation, one minute later than the real one, with Reply and React greyed, several times over about 10 minutes. A label put on the conversation landed on that copy, so it came and went with it.
3. **B9:** filed by Josui Prime under a2943; live, and B9 now passes. Evidence: messages-2027-01-01-run1-B9-evidence.md

4. **B1 step 3: an archive still waiting in Bento runs after a newer text arrives, and puts that text away at Google.** One tab open.
   The self-conversation was archived in Bento at about 12:54:20 UTC. Google dropped it from its list within about 35 s, but Bento's archive stayed queued. A text was sent into the conversation at 12:55:05 and came back unread in Bento's inbox at 12:55:39. Bento went on showing "Waiting for Google Messages: archiving this", and by 12:57:10 the conversation was gone from Google's list and in its Archived list, holding the new text. Bento still showed it unread in the inbox more than a minute later.
   From the code (src/bento/store/actions.py): a waiting action is dropped only when an opposite action replaces it (_drop_opposites_locked, _gave_way_locked). Nothing seen there drops it when a newer text arrives.
   It can wait for minutes: archiving a conversation Google had already archived was held, retried and reported "Bento couldn't look through all of Google Messages' list".

5. **B5 and B6 step 3: Bento can't start or forward a text to the owner's own number.** By number it is refused, and by name it is never offered, though the refusal says to pick the person by name.
   From the code: _messages_recipients in src/bento/store/inbox.py leaves out any conversation named "me". In messages-content.js, bentoMsgNumberDoubt refuses any number Google shows under a name, on the stated ground that the number behind a name can't be read back. On the live page it can: conversation menu, Details shows the name and the number.
   Any number saved as a contact would meet the same refusal when typed. The draft's button also said "(new conversation)" for a number that has one.
6. **B5 step 3: no way to start a group text.** To takes one conversation or one number. Google's own Start chat page offers "Start group conversation".
7. **B4: after a reload, an open conversation can lose sight of its label.** The server's answer for the conversation listed the label on the conversation but on none of its 21 messages.
   From the code: threadLabelObjects in web/static/app-thread.js builds the chips and the picker from the messages only. Reading the conversation's own labels as well would likely fix it. Where the label is stored instead was seen once, with two tabs open: on the list-preview copy of the latest text, which the open conversation normally hides.

## Smaller findings

- A ticked row under the pointer is white text on yellow and can't be read (also in the baseline).
- Reacting scrolls the open conversation back to its first message (also in the baseline).
- An Archived list opened about 10 s after archiving didn't show the conversation until reopened (also in Gmail run 4).
- Archiving a conversation that Google had already archived was still being retried more than three minutes later.
- The "Waiting for Google Messages" line pushes the reply box down when it appears; one press of Send missed because of it. The text and its quote were kept.
- Send's tooltip says "Puts it in Google Messages, where you press Send", and a text on its way says "Waiting for you to press Send", though Bento presses Send itself.
- A search also reported "Couldn't search Messenger: the search didn't work on its page", at 12:18 and again at 13:13 UTC.

## How it was driven

- Sending, replying, reacting, archiving, labelling and opening were real clicks. Scripts only read state, except that the B8 picture and file were pasted into Google's message box by script, since its attach button opens a system file dialog.
- Google's own page draws a second "Sending" copy of every text sent to yourself. Bento ignores it, and it isn't counted as a duplicate here.
- Steps that need a group ran in the self-conversation. The owner's contact card lists a second number, which was not texted because nobody has confirmed it is still his.
- At Josui Prime's request, the test file's download button was pressed once, at about 13:06 UTC, with saving blocked by script. Nothing was logged. Whether Chrome showed a dialog or saved a file could not be seen.

## State left behind

- The self-conversation is in the inbox in Bento and in Google, with no label. Before the run it was in Bento's Trash and archived in Google.
- This run's test texts, one picture and one text file remain in it, with one reaction.
- The unsent forward draft was discarded.
- The run's Messages tab was gone by the B9 re-score. The one opened for the re-score is left open, because it is now the only one Bento has.
