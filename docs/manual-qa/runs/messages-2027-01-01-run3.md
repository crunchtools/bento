- Build: 21da280
- Extension: 0.9.0
- Run by: Dolza 2 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | fail | 21da280 | sent from Google. All three steps: once each, right conversation, right time, in Bento after 1 to 2 s; step 3, into an archived conversation, was back in Google's list after about 1 s and Bento's inbox after about 14 s. **All three arrived already read**, where the case asks for unread. See finding 1 |
| B2 | pass | 21da280 | open in Google: unread there after 9 s, read after 10 s. Closed: unread after 10 s, read after 9 s. Bento changed at once each time |
| B3 | pass | 21da280 | self-conversation: archived in Google 10 s after the click and in Bento's Archived list; Move to Inbox brought it back in Bento at once and in Google after about 11 s. Group step run in the self-conversation under the group rule |
| B4 | pass | 21da280 | approved exception: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." With the conversation open, added and removed from the inbox and again from a search result: on the conversation and its row within about 1 s each time, "Labeled" and "Removed label". Still there after a reload |
| B5 | pass | 21da280 | steps 1 and 2, to the owner's own number: each once in Google and in Bento, about 20 s after starting Compose. Step 1 joined the existing self-conversation, since no never-texted number was approved. Step 3 run in the self-conversation under the group rule: once in both, in Google after 7 s |
| B6 | pass | 21da280 | in the self-conversation under the group rule, on the owner's own message standing in for the contact's. Reply: once after about 2 s, right quote in both. Reply all, a plain message: once after 4 s. Forward to the owner's own number: once after 7 s, with the original's text |
| B7 | pass | 21da280 | on the owner's own message standing in for the contact's. First emoji added, then changed: Bento at once; a timed change was in Google after 2 s, with only the changed emoji left in both. The first emoji waited about 30 s because the runner had just used the Google tab |
| B8 | fail | 21da280 | **The new picture was listed twice in Bento** while it was the newest message, still so after 65 s; the extra row went away when a newer message arrived. It opens at its true size, 360x240. The new PDF passed: in Bento within 8 s, listed once with name and size, opened in its own tab, and Bento serves the whole file (597 bytes, application/pdf). Google shows one of each. See finding 2 |
| B9 | pass | 21da280 | approved exception: "Google Messages on the web has no message search... B9 passes when Bento finds the phrase in the Google Messages history it has stored, opens it and replies, and its search strip says Google Messages can't be searched on the web rather than reporting a failure." An exact phrase from the oldest message in the self-conversation, 2026-12-29, was found within 3 s and the strip said so. Opened from the result; one reply, once in Bento after 7 s and Delivered in Google. See finding 4 for where it opens |
| B10 | pass | 21da280 | with the conversation closed in Google, Bento opened that exact conversation in the existing tab after 1 s; no new tab in the run's tab group, no reload |

**Basic: 8 pass, 2 fail, 0 blocked (8/10; run 2 was 9/10).** Run 18:11 to 18:38 UTC. The live page id, 5467ba4c04be, matches the one computed from 21da280 at the start and the end.

## Findings

1. **B1: texts to yourself arrive read because Bento doesn't recognise the self-conversation.** One leftover empty row, taken from Google's list at 16:24 UTC with no sender, counts as another person speaking. Bento then treats the conversation as one with someone else, so the owner's own texts count as sent and arrive read. Confirmed from Bento's own data (`self_chat` is false, the row is still there at the end). The a3023 patch removes such rows; that it turns B1 green on live data is not tested.
2. **B8: a new picture is listed twice.** Google's list calls it "Picture"; Bento names the message "Photo". The match that hides the list's copy, `_LINE_REPEATS_BUBBLE` in `store/_constants.py`, compares the words and has a special case only for "File" (a3022). From the code, a video, voice message or location may do the same if Google's list uses another word; not tested. The a3023 patch doesn't fix this.
3. **After a search is closed, the inbox can stay out of date until Refresh is pressed.** Seen for over 90 s: the top row was one message behind and two other conversations' newer messages were missing. Bento's server had the right row throughout. From the code: `onCacheDelta` in `app-shell.js` skips the list while a search is showing, the update isn't offered again, and `clearSearch` doesn't reload the list. Affects every platform.
4. **A search result opens at the end of the conversation, not at the message found.** Here the message was one past the 50 Bento loads, so it took "Load older messages" to see it.
5. **Searching with a conversation open shows nothing** until you go back to the list; the results are waiting there.

Smaller:

- Just after B5 step 3, Bento showed the new text above the one before it, with Reply and React greyed. It corrected itself within about 30 s.
- Reacting still scrolls the open conversation back to its first message.
- To still offers nobody for the owner's name, and the button says "(new conversation)" for a number that has one. Both are in the a3023 patch.
- During B9 the strip said LinkedIn's search didn't work on its page. Not looked into.

## Rules used

- Group steps (B3, B5, B6): "if the platform can't form one, it runs in the self-conversation."
- Every message went to the self-conversation or the owner's own number.

## How it was driven

- Real clicks and keys, except that the picture and PDF were pasted into Google's message box by script, since its attach button opens a system file dialog.
- One Messages tab, opened for this run, never reloaded. An older Messages tab stayed open throughout, so Bento reported one duplicate tab; "Use here" was never pressed.
- B2's first closed-conversation try was thrown out and repeated: the runner had just clicked in the Google tab, which makes Bento wait.
- Chrome's PDF viewer can't be captured, so the PDF's page was not seen; the tab opening and the file's contents are the evidence.
- **Runner error, 18:20 UTC.** The label picker wasn't open when the runner typed a label name, so Bento took the letters as shortcuts. By the shortcut list, only two acted: back to the list, and reply, which left a one-letter draft in the self-conversation. Nothing was sent, no other conversation was touched, and the draft was discarded.

## State left behind

- The self-conversation is in the inbox on both sides, read, with no label. No drafts, and nothing of this run's waiting.
- This run's test texts, one picture, one PDF and one reaction remain in it.
- The Messages tab is left open on the self-conversation as the live one, with an empty message box.
