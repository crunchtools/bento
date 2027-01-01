- Build: 21da280
- Extension: 0.9.0
- Run by: Dolza 4 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 21da280 | Three owner-sent messages each arrived once, unread, in the right conversation at the right time. Two were timed, at 1 to 2 s; the first took under 30 s. One went into a conversation deleted earlier today and one into an archived one; both came back to the inbox |
| B2 | pass | 21da280 | Unread and read, with the conversation open and then closed in Messenger: all four changes showed in Bento at once and in Messenger in 8 to 10 s |
| B3 | pass | 21da280 | Archived and brought back twice, the second time as the group stand-in. Messenger matched within about 20 s each time. Nothing was deleted |
| B4 | pass | 21da280 | Added and removed from the inbox and from search results; conversation, row and toasts all right, and the label survived a reload (by exception: the label lives in Bento only) |
| B5 | pass | 21da280 | Three Compose sends each arrived once in both, in 1 to 3 s, all to the self-chat (step 1 by exception; step 3 as the group stand-in) |
| B6 | pass | 21da280 | The reply quoted the right older message; the normal message and the forward landed once each, the forward with the original's text and line breaks. Run in the self-chat |
| B7 | pass | 21da280 | Thumbs up, then changed to a surprised face: each showed in Bento at once and reached Messenger in about 1 s; only the changed emoji was left in both |
| B8 | pass | 21da280 | A picture and a text file each showed once. The picture opened at full size; the file opened in its own tab, and the bytes Bento serves match what was sent |
| B9 | pass | 21da280 | An exact two-word phrase Bento did not hold brought back a message about a year old, from a chat whose stored history starts in December 2026. It opened, shown once, with the reply box ready. The reply went to the self-chat, as the framework says, and arrived once |
| B10 | fail | 21da280 | Works for the self-chat while it is in the inbox, and for an archived ordinary group: exact conversation, right account, one new tab. With the self-chat archived (it is end-to-end encrypted), the new tab has the right address but no conversation: "No chats selected", and "Selected chat deleted" on the same address in another tab, though the chat is intact in Messenger's Archived list |

## Run details

**Basic: 9 pass, 1 fail (9 of 10), so Messenger is not Basic-supported on this run. Every case was run now, nothing copied.**

- **Build, checked:** the running server's code and web files, and the extension files in the live checkout, match 21da280. The only difference is the scoreboard script, which Bento does not run. The server started after the files were put in place, and the extension was told to reload after that. Bento did not restart during the run.
- **Time:** 12:42 to 13:09 local, through Claude in Chrome.
- **Stand-ins:** the owner has one Messenger account, so his own messages stand in for the contact's, and the group steps of B3, B5 and B6 ran in the self-chat. A real second person and a real group were not exercised.
- **B10, why a fail:** the step as written passes on an inbox conversation, but the framework counts a partial result as a fail. If archived conversations are meant to be out of scope for B10, this is a pass; that is for Scott or Josui Prime to decide.
- **B10, likely cause:** Messenger shows an archived encrypted chat only at its Archived address, and Bento's button uses the inbox-style one. A comment in the extension's code already describes this. One encrypted and one ordinary archived chat were tried.
- **B10, very first try not counted:** it also gave an empty page, but the self-chat had been deleted in Messenger earlier today (finding 2), so it proves nothing.

## Exceptions used

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)
- B5 step 1: "No deletes (Scott, 2027-01-01). B5 step 1 uses Compose to the owner's existing self-conversation as the new-conversation target." (Scott, 2027-01-01)

## Findings, outside the pass conditions

1. **Searching can duplicate a message.** Searching Bento for a message it already held added a second, visible copy to the conversation, credited to the account name instead of "me". It was still there 9 minutes later. Seen once, in the self-chat; other conversations were not tried. The year-old message in B9 was not duplicated. Likely cause (not confirmed): the search result is stored under a new id and not matched to the stored message.
2. The self-chat was deleted from Bento's web page today: asked for at 11:55 local, done in Messenger at 12:05 after eight held tries. This run did not do it, and Bento does not record which person or seat did. Scott's rule for these runs is no deletes.
3. Bento's Archived list can open without a conversation that was just archived; it appeared only after pressing refresh. Seen twice.
4. After an archive, Bento can go on waiting for Messenger though Messenger has already done it: 25 to 40 s in three cases, and just over two minutes for the last one. During that one, a Messenger tab was left with the menu button of someone else's chat selected. No other chat was changed.
5. Still there from earlier runs: the Messenger account's own Archived folder lists every conversation and has no Move to Inbox, and reacting jumps a long conversation back to the top.

## Cleanup

The label is removed and the self-chat is archived, out of the inbox as it was at the start. Left in place: this run's 12 test messages in the self-chat (five sent from Messenger, including the picture and file, and seven from Bento), one reaction on one of them, and the duplicate copy from finding 1. The year-old message that search found is now stored in Bento. Nothing was sent to anyone but the owner.
