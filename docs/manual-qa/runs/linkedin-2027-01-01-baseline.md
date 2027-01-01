# LinkedIn manual QA, 2027-01-01 (baseline)

- **Bento:** 0.9.0 as reported by the server; commit 942bc90 as named by Josui Prime. The server does not
  report its commit, so it was not checked independently.
- **Extension:** 0.9.0, reported up to date. Not reloaded before the run, because other platforms were being
  tested in the same Chrome at the same time.
- **Script:** `docs/manual-qa/FRAMEWORK.md` at 2d56578.
- **Run by:** Dolza 4 - Max, through Claude in Chrome, 2026-12-31 23:38 to 23:56 local time.
- **Conversation used:** the existing one-to-one with the approved test contact, who has never written in it.

**Basic: 3 pass, 3 fail, 4 blocked.** LinkedIn is not Basic-supported on this build.

A case is BLOCKED when nothing failed but at least one step could not be run.

| Case | Result | Evidence |
|---|---|---|
| B1 | BLOCKED | No step could be run |
| B2 | PASS | All four changes reached LinkedIn in 11 to 14 s |
| B3 | BLOCKED | One-to-one archive and return pass; group and Trash steps not run |
| B4 | PASS | Added and removed from the inbox and from search |
| B5 | FAIL | Bento cannot start a LinkedIn group |
| B6 | FAIL | The forward shows twice in Bento and loses its line breaks |
| B7 | BLOCKED | Add and change pass on the owner's own message; none from the contact to react to |
| B8 | FAIL | Pictures are not shown in Bento and only link to the conversation; the file opens |
| B9 | BLOCKED | Needs a phrase from the owner |
| B10 | PASS | Opened the exact conversation in the right account |

## Steps

| Step | Result | What was seen, or what it needs |
|---|---|---|
| B1.1 message yourself | BLOCKED | LinkedIn does not offer the owner as a recipient, only other people with the same name. Needs an approved exception |
| B1.2 contact sends | BLOCKED | Needs the test contact to send a message |
| B1.3 contact sends into an archived conversation | BLOCKED | Needs the test contact to send a message |
| B2 conversation open in LinkedIn | PASS | Unread after 14 s, read after 11 s; Bento changed at once. This is the a2913 check |
| B2 conversation closed in LinkedIn | PASS | Unread after 12 s, read after 12 s; Bento changed at once |
| B3.1 one-to-one | PASS | Left and returned to the inbox in both |
| B3.1 group | BLOCKED | Needs a LinkedIn group; Bento holds none, and one needs a second contact |
| B3.2 Trash | BLOCKED | LinkedIn has no Trash, and Bento's Delete chat there is permanent. Needs the owner's OK or an approved exception, and the contact to send |
| B4 from the inbox | PASS | Shown and cleared on the open conversation, right toasts; the added label was on the row after a reload |
| B4 from search | PASS | Same, on the open conversation and the result row |
| B5.1 contact never written to | BLOCKED | A conversation with the contact already exists. Needs another contact |
| B5.2 existing conversation | PASS | Arrived once in both within about 22 s |
| B5.3 group | FAIL | With two names in To, Send stays disabled ("Find this person below and pick them"). LinkedIn's own composer accepts several names |
| B6.1 reply | PASS, limited | Quoted the right message, once in both. Replied to the owner's own message, one-to-one |
| B6.2 reply all | PASS, limited | Landed once in both. One-to-one, not a group |
| B6.3 forward | FAIL | LinkedIn has one copy, Bento shows two, one second apart, still there five minutes later. The blank line between the heading and the text was lost. Sent to the same conversation; a different one needs a second contact |
| B7 add, then change | PASS, limited | The new emoji replaced the old one in both. On the owner's own message; needs one from the contact |
| B8 picture with a caption | FAIL | Shown once (a2913 check), but as a card reading "Photo, Open in LinkedIn", with no picture or file name. It opens the conversation, not the picture |
| B8 picture alone | FAIL | Same card, shown once; its link has the same target. Not clicked separately |
| B8 file | PASS, limited | Shown once by name; its link returned the PDF |
| B9 | BLOCKED | Needs an exact phrase from a message Bento does not hold. Opening old conversations to find one makes Bento store them. Replying also needs an approved contact |
| B10 | PASS | Opened in a new tab |

All attachments were sent by the owner from LinkedIn, because the contact has sent nothing.

## Exceptions used

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and
  it survives a reload." (Scott, 2027-01-01)

## Also seen, outside the cases

- Pressing Enter in Search while a conversation is open leaves that conversation on screen. The results are behind
  it until the back arrow is pressed.
- Adding a reaction scrolls the open conversation back to its first message.
- After a send, the conversation's row shows the new time but keeps its old place in the inbox list. Not checked
  whether that is intended.

## Cleanup

Label removed, unsent draft discarded, conversation returned to Archived in both. Left in place: seven test
messages to the contact (four from Bento, three from LinkedIn) and one reaction on the owner's own message.
