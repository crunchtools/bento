# Google Messages: 2027-01-01, run 1

- Bento: 0.9.0, commit a6c7d68 or later as named by Josui Prime. The server doesn't report a commit; its web-page build id, e0c03ec18c8f, matches the one computed from 8c48eb9, so the web files are that commit's or unchanged since
- Extension: 0.9.0, connected, one version seen
- Build change during the run: the server restarted about 12:56 UTC and has been on ad8e2bc since, as named by Josui Prime and Dolza 3 - Vertex. The web-page build id did not change. B8, the first B9 try, B2, B3 and the failing half of B1 step 3 began before it
- Runner: Dolza 2 - Max, through Claude in Chrome
- Script: manual-qa-FRAMEWORK.md, 2027-01-01 11:42 UTC copy (B3 is archive only; no deletes)
- Test contact: the owner himself (self-conversation, own number)
- Status: running

| Case | Result | Evidence |
|---|---|---|
| B1 | fail | one tab. Steps 1 and 2, sent from Google: in Bento about 2 s later, once, unread, right time, no duplicate. Step 3, into an archived conversation: once the archive had settled, back in both inboxes, once and unread, about 32 s after sending. Sent while the archive was still waiting in Bento: the archive ran afterwards and Google put the conversation away with the new text in it, while Bento showed it unread in the inbox |
| B2 | pass | one tab. With the conversation open in Google: unread there about 9 s after the click, read again within about 17 s. Closed: unread reached Google about 50 s after the click, because Bento waits until nobody has touched the Messages tab for a minute and the runner just had; it said so. Read then took about 9 s. Bento changed at once every time |
| B3 | pass | self-conversation archived and brought back: Google said "Conversation archived" and "Conversation unarchived" within about 10 s each. The group step ran in the self-conversation, since the owner has no group of his own numbers only. An Archived list opened about 15 s after archiving did not show it until reopened; see Findings |
| B4 | RUNNING | approved exception, labels live in Bento only (Scott, 2027-01-01). From the inbox with the row ticked: added at once, toast "Labeled", survived a reload; removed with the conversation open, toast "Removed label", cleared in both places. Once, after the reload, the row had the label and the open conversation did not. To be repeated with one tab; the search-results half waits for the hold on searches |
| B5 | fail | Steps 1 and 2, to the owner's own number: refused, "Google Messages has that number under a name or shows a different one, so Bento can't check it; pick the person by name". By name, To offers nobody for the owner's name or "me". The refusal showed in Drafts about a minute after Send; nothing was sent. Step 3, a group: two numbers in To are refused ("That isn't a full phone number") and the picker takes one conversation |
| B6 | fail | in the self-conversation, as the owner has no group of his own numbers only. Step 1, Reply: about 3 s, once, with the right quote in Bento and in Google. Step 2, Reply all (a plain message): about 2 s, once in both. Step 3, Forward: the original's text was filled in, but it could not be sent to the owner, for the reason in B5 |
| B7 | pass | on the owner's own message standing in for the contact's: the first emoji, then changed. Bento showed the change at once and Google about 3 s later; only the changed emoji was left on the message in both |
| B8 | fail | picture: shown once and opened in a tab at its true size, 320x200. Text file: Bento showed only the word "File", with no name and nothing to open or download; Google shows its name, size and a download button |
| B9 | fail | Bento said "Couldn't search Google Messages: the search didn't work on its page. Search again in a minute." The live Google page has no message search: no element naming search, no search field, nothing in the main or conversation menu. Run with a recent phrase, since no phrase can work without a search box |
| B10 | pass | with no conversation open in Google, Bento opened that exact conversation in the existing Messages tab within about 4 s; no new tab in the run's tab group |

## To file (this seat can't create Desk items: "403: admin only")

1. **B8: a file in Google Messages shows in Bento only as "File".** Its name is missing and it can't be opened.
   Probe: the bubble holds `mws-file-message-part` with the label "You sent a file: <name>. Sent on ...", then `mws-file-download[data-e2e-file]` with the name, the size and a button labelled "Download file attachment".
   In messages-content.js, bentoMsgMediaLabel turns the part's tag into "File", and only `img` elements are collected for reading. Bento's stored message has empty `files` and `attachments`.
2. **Two Messages tabs: Bento can work in the one Google has switched off.** A mark-unread was settled as done in about 9 s while the live page still showed the conversation read. A send failed with "couldn't look through all of Google Messages' list", then went through on a retry once the session had moved back.
   From the code: findMessagesTab in background.js takes the first tab that answers; nothing there checks for Google's "Use Google Messages for web here?" notice. That Bento used the switched-off tab is inferred, not seen.
   Also seen with two tabs open: an older text came back as a second copy in the open conversation, one minute later than the real one, with Reply and React greyed, several times over about 10 minutes. A label put on the conversation landed on that copy, so it came and went with it.
3. **B9:** filed by Josui Prime under a2943. Evidence: messages-2027-01-01-run1-B9-evidence.md

4. **B1 step 3: an archive still waiting in Bento runs after a newer text arrives, and puts that text away at Google.** One tab open.
   The self-conversation was archived in Bento at about 12:54:20 UTC. Google dropped it from its list within about 35 s, but Bento's archive stayed queued. A text was sent into the conversation at 12:55:05 and came back unread in Bento's inbox at 12:55:39. Bento went on showing "Waiting for Google Messages: archiving this", and by 12:57:10 the conversation was gone from Google's list and in its Archived list, holding the new text. Bento still showed it unread in the inbox more than a minute later.
   From the code (src/bento/store/actions.py): a waiting action is dropped only when an opposite action replaces it (_drop_opposites_locked, _gave_way_locked). Nothing seen there drops it when a newer text arrives.
   It can wait for minutes: archiving a conversation Google had already archived was held, retried and reported "Bento couldn't look through all of Google Messages' list".

5. **B5 and B6 step 3: Bento can't start or forward a text to the owner's own number.** By number it is refused, and by name it is never offered, though the refusal says to pick the person by name.
   From the code: _messages_recipients in src/bento/store/inbox.py leaves out any conversation named "me". In messages-content.js, bentoMsgNumberDoubt refuses any number Google shows under a name, on the stated ground that the number behind a name can't be read back. On the live page it can: conversation menu, Details shows the name and the number.
   Any number saved as a contact would meet the same refusal when typed. The draft's button also said "(new conversation)" for a number that has one.
6. **B5 step 3: no way to start a group text.** To takes one conversation or one number. Google's own Start chat page offers "Start group conversation".
