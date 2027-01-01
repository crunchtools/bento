# LinkedIn manual QA, 2027-01-01, run 3

- **Bento:** 0.9.0 as shown in Settings; commit 13fe23b as named by Josui Prime. Bento does not show its commit, so it
  was not checked independently.
- **Extension:** 0.9.0, one copy active. Josui Prime reloaded it right after the 13fe23b deploy; not reloaded again for
  this run, because other platforms were being tested in the same Chrome.
- **Script:** `docs/manual-qa/FRAMEWORK.md` at 13fe23b, plus the LinkedIn B1 and B3 exceptions added during the run.
- **Run by:** Dolza 4 - Max, through Claude in Chrome, 02:29 to 03:05 local time.
- **Conversations used:** the one-to-one with the approved test contact for every send; a long one-to-one with
  many messages for the steps that send nothing.

**Basic: 9 pass, 1 fail (9 of 10).** LinkedIn is not Basic-supported on this build. B9 fails; the bug is filed as a2968.

| Case | Result | Evidence |
|---|---|---|
| B1 | PASS | Each arrived once, in the right conversation, with the right time, in 8 to 14 s |
| B2 | PASS | All four changes showed in Bento at once and in LinkedIn within about 16 s |
| B3 | PASS | Archive and return pass in both. Trash step passes by exception |
| B4 | PASS | Added and removed from the inbox and from search, right toasts; the added label survived a reload |
| B5 | PASS | Each message arrived once in both, for the contact only |
| B6 | PASS | Reply quoted the right message; the forward arrived once with its line breaks |
| B7 | PASS | The second emoji replaced the first in both |
| B8 | PASS | Pictures show and open; the PDF opens |
| B9 | FAIL | Bento's search never runs on LinkedIn, but is shown as done (a2968) |
| B10 | PASS | Opened the exact conversation in a new tab |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1, B1.2 | PASS, by exception | One message sent from LinkedIn stood in for both. 8 s |
| B1.3 | PASS, by exception | Sent into a conversation archived from Bento; back in the inbox in both after 14 s |
| B2, conversation open in LinkedIn | PASS | Unread after 10 s and it stayed unread; read after 14 s |
| B2, conversation closed in LinkedIn | PASS | Unread within 9 s and it stayed unread; read between 10 and 16 s |
| B3.1 one-to-one | PASS | Brought back from Archived within 12 s; archived again at the end. Both showed in LinkedIn |
| B3.1 group | PASS, run one-to-one | On the contact's conversation. Archived, then returned from Archived, in both |
| B3.2 Trash | PASS, by exception | LinkedIn has no Trash and Bento's Delete chat is permanent. Bento asked first and said it can't be undone; cancelled, nothing deleted |
| B4 from the inbox, and from search | PASS, by exception | Changed at once on the open conversation and on its row |
| B5.1 someone never written to | PASS, limited | Picked through Find on LinkedIn. A conversation already existed, so it went there; starting a new one was not tested |
| B5.2 existing conversation | PASS | Once in both within 20 s |
| B5.3 group | NOT RUN as a group | LinkedIn can't form one from the contact and the owner. Covered one-to-one by B5.1 and B5.2 |
| B6.1, B6.2 | PASS, limited | One-to-one, and answering the owner's own message, because the contact has written none |
| B6.3 forward | PASS, limited | Sent back to the same conversation, the only one allowed. One copy in both, also after a reload |
| B7 | PASS, limited | On the owner's own message, for the same reason. Each change reached LinkedIn within 11 s |
| B8 | PASS, limited | Used attachments the owner sent from LinkedIn before this run, not new ones |
| B9 | FAIL | See below |
| B10 | PASS | Same conversation id, right account |

## B9 in detail

Bento was searched for a two-word phrase. It marked LinkedIn as searched, with no LinkedIn hits. The same words typed into
LinkedIn's own message search listed many conversations. Three that Bento had not brought back were opened, and all three
hold the exact phrase; in one it is in the only message. Opening and replying to a result was not tested.

Cause, reproduced by hand in a LinkedIn tab: `typeSearch()` in `extension/chrome/linkedin-content.js` fills the search box
and sends a scripted Enter `keydown`. LinkedIn ignores it and sends no query. Adding a scripted Enter `keyup` made the
search run. The search also reports a timeout as "no matches", which is why the failure looks like a clean result.

For a retest: a message that LinkedIn shows in this Chrome is stored in Bento, so search Bento first and LinkedIn second.

## Exceptions used

- B1: "LinkedIn can't message yourself, and the stand-in for the contact's message is one the owner sent, which arrives
  already read. B1 passes when it shows once, in the right conversation and at the right time; the unread check is not
  applicable." (Scott (platform limits are exceptions), 2027-01-01)
- B3, step 2, as relayed by Josui Prime after the step was run: it passes when Bento asks first and says the delete can't be
  undone, and the runner then cancels. Not quoted, because it was not yet in this seat's copy of the script.
- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it
  survives a reload." (Scott, 2027-01-01)

## Also seen, outside the cases

- Marking a conversation read or unread in LinkedIn's Archived list removes its row until a reload. From the code,
  `threadBelongsToView` in `web/static/cache.js` has no case for that list, which other platforms share.
- LinkedIn's Archived list in the sidebar also shows conversations that are in the inbox. This is by design in the code; the
  top-level Archived list is correct.
- While one conversation was open in LinkedIn and marked unread, acting on a different one in Bento was followed by the
  first turning read in both. Seen once; the cause was not checked.
- Running a search with a conversation open leaves the results hidden behind it, as in the first run.

## Cleanup

Test label removed, no LinkedIn drafts left, the conversation used for the steps that send nothing is archived and read
again. One slip: the vanishing row made a click land on someone else's conversation and mark it unread; it was set back to
read and checked in both. Six old conversations were opened in LinkedIn while testing B9, and Bento may now hold their
messages. Left in place: seven test messages to the contact (two from LinkedIn, five from Bento) and one reaction on the
owner's own message. The contact's conversation is in the inbox, where it was at the start.
