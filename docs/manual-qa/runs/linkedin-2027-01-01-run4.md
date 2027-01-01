# LinkedIn manual QA, 2027-01-01, run 4

- **Bento:** commit 0314a20 as named by Dolza 3 - Vertex. Bento does not show its commit, so it was not checked independently.
- **Extension:** reloaded by Dolza 3 - Vertex right after the 0314a20 deploy.
- **Script:** `docs/manual-qa/FRAMEWORK.md`, the copy refreshed on the day (B3 is archive and unarchive only).
- **Run by:** Dolza 4 - Max, through Claude in Chrome. Each result names the build it was
  seen on, because the run may finish on a later one. An earlier start on 8c48eb9 was dropped when Bento was updated.

**Basic so far: 4 pass, 6 pending, none failed.** B1, B5, B6 and B7 send messages or a reaction and wait for Scott's go-ahead. B9
and half of B4 wait for the hold on Bento searches. No messages have been sent.

| Case | Result | Evidence |
|---|---|---|
| B1 | PENDING | |
| B2 | PASS | Every change showed in Bento at once and in LinkedIn within about 25 s, open and closed (0314a20) |
| B3 | PASS | Archived and returned in both, each within about 30 s (0314a20) |
| B4 | PENDING | Inbox half done; search half waits for the hold on Bento searches |
| B5 | PENDING | |
| B6 | PENDING | |
| B7 | PENDING | |
| B8 | PASS | Pictures show and open; the PDF opens; LinkedIn shows the same (0314a20) |
| B9 | PENDING | Waits for the hold on Bento searches |
| B10 | PASS | Opened the exact conversation in a new tab (0314a20) |

## Steps

| Step | Result | What was seen |
|---|---|---|
| B1.1 message from yourself | PENDING | |
| B1.2 message from the contact | PENDING | |
| B1.3 into a conversation archived earlier | PENDING | |
| B2 conversation open in LinkedIn | PASS | Unread, then read. Each showed in LinkedIn when checked 16 s later (0314a20) |
| B2 conversation closed in LinkedIn | PASS | Unread, then read. Each showed in LinkedIn when checked about 25 s later; Bento took the tab to the conversation and back (0314a20) |
| B3.1 one-to-one | PASS | Brought back from Archived, then archived again. Each showed in Bento within 7 s and in LinkedIn when checked about 27 s later (0314a20) |
| B3.1 group | PASS, run one-to-one | On the contact's conversation, since LinkedIn can't form a group of the contact and the owner. Archived, then returned from Archived, in both (0314a20) |
| B4 from the inbox | PASS, by exception | Added and removed on the open conversation, right messages. Surviving a reload is checked with the search half (0314a20) |
| B4 from search | PENDING | |
| B5.1 someone never written to | PENDING | |
| B5.2 existing conversation | PENDING | |
| B5.3 group | PENDING | |
| B6.1 reply | PENDING | |
| B6.2 reply all | PENDING | |
| B6.3 forward | PENDING | |
| B7 react, then change it | PENDING | |
| B8 picture and file | PASS, limited | Three pictures and a PDF the owner sent earlier, each shown once in both. New ones were not sent (0314a20) |
| B9 old message comes back | PENDING | |
| B9 open the result, reply box | PENDING | |
| B10 open in LinkedIn | PASS | Same conversation id, right account, one new tab (0314a20) |
