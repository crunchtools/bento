- Build: 90a28f3
- Extension: 0.9.0
- Run by: Dolza 2 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 90a28f3 | sent from Google. Steps 1 and 2: in Bento after 11 to 22 s and about 4 s, once each, unread, right time on arrival. Step 3, into an archived conversation: back in Google's list at once and in Bento's inbox unread after about 20 s. Step 3 with the archive still waiting, the run 1 failure: back in the inbox unread after about 12 s, the archive dropped, still in Google's list 85 s later. See finding 3 for a row time that later reads a minute late |
| B2 | pass | 90a28f3 | open in Google: unread there 8 s after the click, read 9 s. Closed: unread 8 s, read 8 s. Bento changed at once each time |
| B3 | pass | 90a28f3 | self-conversation: archived in Google 8 to 10 s after the click, in Bento's Archived list; brought back with Move to Inbox, unarchived in Google after 10 s. Group step run in the self-conversation under the group rule. See finding 2 for a case that is refused |
| B4 | pass | 90a28f3 | approved exception, labels live in Bento only. Added with the conversation open: on the conversation and its row at once, "Labeled". After a reload it was still on the open conversation and ticked in the picker (run 1's failure), and was removed there, "Removed label". Added and removed again from search results with the row ticked |
| B5 | pass | 90a28f3 | steps 1 and 2, to the owner's own number: each in Google as Delivered and in Bento, once, within about 20 s (refused in run 1). Step 3 run in the self-conversation under the group rule: once in both. Bento can't start a group text at all; see "Rules used" |
| B6 | pass | 90a28f3 | in the self-conversation under the group rule. Reply: once within 10 s, right quote in both. Reply all, a plain message: once within 13 s in both. Forward to the owner's own number: once within 18 s in both, with the original's text (could not be sent in run 1) |
| B7 | pass | 90a28f3 | on the owner's own message standing in for the contact's: first emoji in Google after 2 s, changed one after 1 s; only the changed one left in both |
| B8 | fail | 90a28f3 | picture: shown once, opens at its true size, 320x200. Run 1's text file: now has its name and size, and Bento holds its full contents; not clicked, since it would be a download. **A new PDF sent in this run could not be opened:** "open Google Messages to get it", still so when last looked at nearly two minutes after sending. It also showed twice until a newer text arrived. See finding 1 |
| B9 | pass | 90a28f3 | approved exception, Google Messages has no message search on the web. An exact phrase from a text of 2026-12-29 found the self-conversation within 3 s; the strip said "Google Messages can't be searched on the web; showing stored messages". Opened from the result at that text; one reply, Delivered in Google and once in Bento within 15 s |
| B10 | pass | 90a28f3 | with the conversation closed in Google, Bento opened that exact conversation in the existing tab within 5 s; no new tab in the run's tab group, no reload |

## Run details

- Bento: 0.9.0, build **90a28f3** for all ten verdicts. The live web page id, 160173af285d, is the same as computed from that commit, at the start and the end
- Extension: 0.9.0, connected. Dolza 3 - Vertex reports it was reloaded for 90a28f3; the extension itself reports only 0.9.0
- Runner: Dolza 2 - Max, through Claude in Chrome, 15:33 to 16:19 UTC
- Script: manual-qa-FRAMEWORK.md, identical to the repo's copy at 66962dd
- Test contact: the owner himself. Every message went to the self-conversation or the owner's own number
- Tabs: one Messages tab, opened for this run, never reloaded; no "Use here" notice appeared
- **Basic: 9 pass, 1 fail, 0 blocked (9/10; run 1 5/10, baseline 0/10)**

## Rules used

- Group steps (B3, B5, B6): "A group step uses the largest group the owner can form from his own accounts (and Brian on LinkedIn); if the platform can't form one, it runs in the self-conversation." The owner has one confirmed number. Josui Prime confirmed this reading for B5 step 3.
  Bento itself can't start a group text: two numbers in To give "That isn't a full phone number". Filed as a3004, for after 0.10.
- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)
- B9: "B9 passes when Bento finds the phrase in the Google Messages history it has stored, opens it and replies, and its search strip says Google Messages can't be searched on the web rather than reporting a failure." (Scott, 2027-01-01)

## Findings

1. **B8: a file Bento fails to copy once blocks every later file until the Messages tab is reloaded, which the one-tab rule forbids.**
   The PDF was sent from Google at about 16:15. At 16:17:04 `window.bentoFileMissed` was true in the Messages page: Bento had pressed Google's Download button and been handed nothing within 20 s. takeMessagesFile in background.js then answers "an earlier file never came" for every file until the page is loaded again.
   Why nothing came is not known. The PDF was probably pressed within seconds of being sent; run 1's text file, hours old, was copied fine.
   By the code's own comment, such a press may have saved the file another way, so qa-run2-file.pdf may be in Chrome's downloads. Not checked.
   While the file was the newest message, Bento also listed a second copy called "File", with Reply and React greyed.
2. **A conversation whose newest text contains the word "archive" can't be archived.** Bento moves it, then puts it back within about 75 s with "Messages control not on allow-list". The same conversation archived in 10 s once its newest text had other words.
   From the code: driveRow in messages-content.js looks for an Archive control among the row's links, and the row itself is a link that holds the newest text. Nothing wrong is pressed.
3. **The inbox row's time can read a minute late**, seen on three texts, for example 11:02 for one sent at 11:01, until Bento next reads the conversation. The time stored for the first, and the times in the open conversation, were right. Google's list showed "1 min" then, so Bento probably works the time out from that.
4. **57d824e could not send a Google Messages text.** Draft 324 was typed into the right conversation at about 15:34 and never sent; at 15:40:53 Bento said "Not sent: it was still waiting for you to press Send in Google Messages" and had cleared the box. Reverted in 90a28f3, where one Retry sent it once, in about 4 s.

Smaller:

- To still offers nobody for the owner's name or "me", and the button says "(new conversation)" for a number that has one.
- "Waiting for Google Messages: marking this read" showed twice at once above a conversation.
- Reacting still scrolls the open conversation back to its first message.
- Bento's Archived list can still be out of date for a moment when first opened.
- Fixed since run 1: a ticked row under the pointer can be read.

## How it was driven

- Sending, replying, reacting, archiving, labelling and opening were real clicks and keys. The PDF was pasted into Google's message box by script, since its attach button opens a system file dialog. Going back to an earlier Google view used the page's own history, not a reload.
- **Runner error, 15:52:48 to 15:55:35 UTC.** To watch progress, the runner read /api/actions/pending, at first once and then every second. That read is not passive: it hands the action over and marks it sent, so the extension never gets it. Two archives of the self-conversation were caught this way. Both results were thrown out and the steps run again. The log shows no one else's action caught, but about 15 s of it (15:54:17 to 15:54:31) was not kept.
- Google draws a second "Sending" copy of most texts sent to yourself. Message ids show one real text each time.

## State left behind

- The self-conversation is in the inbox in both, unread in Bento, with no label. No drafts and nothing waiting for Google Messages.
- This run's test texts, one PDF and one reaction remain in it.
- The Messages tab is left open and still has the file block from finding 1.
