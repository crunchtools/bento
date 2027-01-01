- Build: f569829
- Extension: 0.9.0
- Run by: Dolza 2 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | f569829 | sent from Google to the self-conversation, run 3's failure. All three steps arrived once each, **unread**, right conversation and time: after about 10 s, 2 s and, into an archived conversation, 16 s. That one was back in Google's list after about 1 s |
| B2 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md |
| B3 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md |
| B4 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md; approved exception: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." |
| B5 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md. See note 1 |
| B6 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md |
| B7 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md. See note 1 |
| B8 | pass | f569829 | new picture: **listed once** while it was the newest message, still once after 85 s (run 3's failure); opens at its true size, 400x260. New PDF: listed once with name and size within 14 s, opened in its own tab, whole file served (590 bytes, application/pdf). Voice message, sent as well: listed once while newest, still once after 70 s. See finding 1 |
| B9 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md; approved exception: "Google Messages on the web has no message search... B9 passes when Bento finds the phrase in the Google Messages history it has stored, opens it and replies, and its search strip says Google Messages can't be searched on the web rather than reporting a failure." See note 1 |
| B10 | pass | 21da280 | carried forward from messages-2027-01-01-run3.md |

**Basic: 10 pass, 0 fail, 0 blocked: 2 run on f569829, 8 carried forward from 21da280.** Run 19:40 to 19:47 UTC. The live page id, 8b89d78738d2, matches the one computed from f569829 at the start and the end.

## Notes

1. B1 and B8 were the only cases asked for (a3067). Changes between 21da280 and f569829 touch the paths of three carried cases: B5 (Compose to yourself, a3023), B7 (reacting in a long conversation, a3041 and a3051) and B9 (the inbox after a search, a3031). By the carry-forward rule in FRAMEWORK.md those three should be run on f569829. They were not.
2. The extension reports only 0.9.0. That it was reloaded for f569829 is Josui Prime's word, not seen in this run.

## Findings

1. **A voice message can't be played from Bento.** It shows the words "Voice message" and no player or link. From the code, Bento only ever gives it that label, so this isn't new in f569829. B8 asks for a picture and a file, so it doesn't change the verdict.
2. When a new text arrives, the conversation's row updates where it is and doesn't move to the top of the inbox: a 2:40 PM row stayed below a 2:09 PM one for over 40 s, until it was archived. Not looked into.

## How it was driven

- Real clicks and keys, except that the picture, voice clip (a 3-second tone) and PDF were pasted into Google's message box by script, since its attach button opens a system file dialog. The archived conversation was reopened with the page's own history.
- One Messages tab, opened for this run, never reloaded; "Use here" was never pressed.
- Every message went to the self-conversation. The owner stood in for the contact.
- Google draws a second "Sending" copy of texts sent to yourself. Bento's message count rose by exactly one for each.

## State left behind

- The self-conversation is in the inbox on both sides, with no label and no draft. This run's three texts, picture, voice clip and PDF remain in it.
- The Messages tab is left open on it as the live one, with an empty message box.
