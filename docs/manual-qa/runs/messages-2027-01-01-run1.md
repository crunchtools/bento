# Google Messages: 2027-01-01, run 1

- Bento: 0.9.0, commit a6c7d68 or later as named by Josui Prime. The server doesn't report a commit; its web-page build id, e0c03ec18c8f, matches the one computed from 8c48eb9, so the web files are that commit's or unchanged since
- Extension: 0.9.0, connected, one version seen
- Runner: Dolza 2 - Max, through Claude in Chrome
- Script: manual-qa-FRAMEWORK.md, 2027-01-01 11:42 UTC copy (B3 is archive only; no deletes)
- Test contact: the owner himself (self-conversation, own number)
- Status: running

| Case | Result | Evidence |
|---|---|---|
| B1 | RUNNING | steps 1 and 2 sent from Google Messages: each once in Bento within 20 s; step 2 unread. Step 3 into a conversation in Bento's Trash and archived at Google: back in both inboxes, unread. Bento listed the step 3 text twice for up to about 90 s, then once |
| B2 | PENDING | |
| B3 | PENDING | |
| B4 | PENDING | |
| B5 | PENDING | |
| B6 | PENDING | |
| B7 | PENDING | |
| B8 | PENDING | |
| B9 | fail | Bento said "Couldn't search Google Messages: the search didn't work on its page. Search again in a minute." The live Google page has no message search: no element naming search, no search field, nothing in the main or conversation menu. Run with a recent phrase, since no phrase can work without a search box |
| B10 | PENDING | |
