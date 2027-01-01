- Build: f569829
- Extension: 0.9.0
- Run by: Dolza 4 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B2 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B3 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B4 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B5 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B6 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B7 | pass | f569829 | On the message from run 5's failure: the thumbs up showed in Bento at once and was on LinkedIn when checked within a minute; changed to a clap, LinkedIn showed it in about 6 s and only the clap after 11 s. Nothing was held, and the view stayed where it was scrolled |
| B8 | pass | f569829 | The second account's 10.4 MB PDF opened from Bento in its own tab. Bento served all 10,437,473 bytes as a PDF; LinkedIn shows the same file as 10 MB. The small text file is served too |
| B9 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |
| B10 | pass | 21da280 | Carried forward from run 5, not re-run on f569829 |

## Run details

**Re-run: 2 passes of 2.**

- **Scope:** a re-check of what failed in run 5, at Josui Prime's direction. Rows marked 21da280 were not run again: they show run 5's result on run 5's build. FRAMEWORK.md says a case is never copied from an earlier run, so this file does not show ten passes on one build.
- **Build:** as named by Josui Prime. Bento does not show its commit, so it was not checked independently.
- **Time:** 14:33 to 14:41 local, through Claude in Chrome in the run's own tabs.
- **B7, not covered:** the exact cause suspected in run 5, a conversation that began after the LinkedIn tab loaded. An extension reload also reloads the LinkedIn tab, and Josui Prime says one was done for this build, so by now the conversation is older than the tab. The owner and his second account can have only one one-to-one conversation, so a new one could not be started within the allowed recipients.
- **B7, view:** checked on the change step, with the conversation scrolled part-way down. The scroll position did not move.
- **B8:** the file is the one the second account sent before run 5. No new file was sent.

## Cleanup

Left in place in the conversation with the second account: one long test message, and the clap on its message.
