- Build: 21da280
- Extension: 0.9.0
- Run by: Dolza 4 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 21da280 | Three owner-sent messages arrived once each, right conversation and time, in 8 to 15 s, one of them into an archived conversation, which came back to the inbox (by exception: no unread check on those). Messages from the second test contact also arrived once, unread, with the right sender |
| B2 | pass | 21da280 | Unread and read, with the conversation open and then closed in LinkedIn: all four changes showed in Bento at once and in LinkedIn in 11 to 13 s |
| B3 | pass | 21da280 | Archived and returned in both, LinkedIn within about 15 s each time. The group step was run on a one-to-one |
| B4 | pass | 21da280 | Added and removed from the inbox and from search results; right toasts, conversation and row both changed, and the label survived a reload (by exception: the label lives in Bento only) |
| B5 | pass | 21da280 | A new message through Find on LinkedIn and one to the stored conversation each arrived once in both. Both went to an existing conversation; the group step was not run as a group |
| B6 | pass | 21da280 | The reply quoted the right message, and the normal message and the forward landed once each, line breaks kept. Run one-to-one, on the owner's own messages |
| B7 | fail | 21da280 | On a message from the test contact, Bento showed the thumbs up and then the clap at once; LinkedIn showed no reaction, still none over 6 minutes later. Bento said it was waiting for the conversation to open in LinkedIn, though it was open there. The same two steps on the owner's own message in an older conversation worked in both |
| B8 | fail | 21da280 | The contact's two files each show once, by name, as in LinkedIn. The 36-byte text file is served by Bento as a download. The 10 MB PDF does not open from Bento: its link, marked "opens in LinkedIn", goes to the conversation there. An older picture and a small PDF each open in their own tab |
| B9 | pass | 21da280 | A three-word phrase with nothing stored brought back 3 conversations from 2021 to 2025 in about 10 s, the same 3 LinkedIn lists. The oldest opened with its reply box; the reply was sent to the test contact from another search result and arrived once |
| B10 | pass | 21da280 | Opened the exact conversation, right account, in one new tab |

## Run details

**Basic: 8 pass, 2 fail (8 of 10).** The build is as named by Josui Prime; Bento does not show its commit, so it was not checked independently.

- **B7, likely cause (not confirmed):** the conversation began after the LinkedIn tab was loaded, so Bento does not recognise it as open in that tab, and keeps waiting instead of reloading it.
- **B8, cause:** Bento keeps LinkedIn files up to 8 MB. This PDF is 10.4 MB, so Bento links to LinkedIn instead. It is scored a fail because the script says each attachment opens or downloads from Bento and no exception covers large files.
- **B8, not clicked:** the text file, because the run allowed no downloads. Bento's answer was checked instead: right size, offered as a download. The contact sent no picture, so the picture and small PDF are ones the owner sent before this run.
- **Groups:** the second test contact was added part-way through. A real group of the owner and both contacts is now possible, and was not tried. B3, B5 and B6 are passes on one-to-one conversations only.

## Exceptions used

- B1: "LinkedIn can't message yourself, and the stand-in for the contact's message is one the owner sent, which arrives already read. B1 passes when it shows once, in the right conversation and at the right time; the unread check is not applicable." (Scott (platform limits are exceptions), 2027-01-01)
- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)

## Also seen, outside the cases

- Reacting in a long conversation jumps it back to the top, both times tried.
- The top-level Archived list stops at the newest 200, and LinkedIn's own Archived list in the sidebar has no Move to Inbox. An older conversation could be brought back only by searching from Archived.
- "Couldn't apply 1 action — restored" appeared right after a LinkedIn action that had worked. It was about an hour-old Slack action; the message names neither.
- Searching with a conversation open still leaves the results hidden behind it, as in earlier runs.

## Cleanup

The test label is removed, and the conversation used for the steps that send nothing is archived and read again, as it started. Left in place: nine test messages to the first contact (three from LinkedIn, six from Bento), one reaction on one of them, and the reaction to the second contact's message, still waiting in Bento. Messages from the conversations that search opened may now be stored in Bento.
