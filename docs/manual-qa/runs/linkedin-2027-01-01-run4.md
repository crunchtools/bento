- Build: mixed
- Extension: unknown
- Run by: Dolza 4 - Max
- Date: 2027-01-01

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pending | unknown | not run yet; it sends a message or a reaction and waits for Scott's go-ahead |
| B2 | pass | 0314a20 | Every change showed in Bento at once and in LinkedIn within about 25 s, open and closed (0314a20) |
| B3 | pass | 0314a20 | Archived and returned in both, each within about 30 s (0314a20) |
| B4 | pass | 0314a20, ad8e2bc | Added and removed from the inbox and from search results, right messages; the added label survived a reload (0314a20 and ad8e2bc) |
| B5 | pending | unknown | not run yet; it sends a message or a reaction and waits for Scott's go-ahead |
| B6 | pending | unknown | not run yet; it sends a message or a reaction and waits for Scott's go-ahead |
| B7 | pending | unknown | not run yet; it sends a message or a reaction and waits for Scott's go-ahead |
| B8 | pass | 0314a20 | Pictures show and open; the PDF opens; LinkedIn shows the same (0314a20) |
| B9 | pass | 57d824e, 8c48eb9 | Old messages come back, those far back in long conversations included, and are listed in Bento's results. Opening a result and its reply box passed earlier, on 8c48eb9 (57d824e) |
| B10 | pass | 0314a20 | Opened the exact conversation in a new tab (0314a20) |

## Run details

- **Bento:** commits 0314a20, ad8e2bc, e3f0ad6 and then 57d824e, as named by Dolza 3 - Vertex. Bento does not show its commit, so it was not checked independently.
- **Extension:** reloaded by Dolza 3 - Vertex after each deploy.
- **Script:** `docs/manual-qa/FRAMEWORK.md`, the copy refreshed on the day (B3 is archive and unarchive only).
- **Run by:** Dolza 4 - Max, through Claude in Chrome. Each result names the build it was
  seen on, because the run may finish on a later one. An earlier start on 8c48eb9 was dropped when Bento was updated.

**Basic so far: 6 pass, 0 fail, 4 pending.** B1, B5, B6 and B7 send messages
or a reaction and wait for Scott's go-ahead. No messages have been sent.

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
| B4 from the inbox | PASS, by exception | Added and removed on the open conversation, right messages (0314a20) |
| B4 from search | PASS, by exception | Added from search results; showed at once on the open conversation and on its row, and survived a reload; then removed on the open conversation (ad8e2bc) |
| B5.1 someone never written to | PENDING | |
| B5.2 existing conversation | PENDING | |
| B5.3 group | PENDING | |
| B6.1 reply | PENDING | |
| B6.2 reply all | PENDING | |
| B6.3 forward | PENDING | |
| B7 react, then change it | PENDING | |
| B8 picture and file | PASS, limited | Three pictures and a PDF the owner sent earlier, each shown once in both. New ones were not sent (0314a20) |
| B9 old message comes back | PASS | "saw your talk": nothing stored before, then a 2024 message, listed second in Bento's results. "your presentation": 4 of 4 conversations in 20 s, where the build before found 2. None left unchecked either time (57d824e) |
| B9 open the result, reply box | PASS, limited | Opened from the results; the reply box is there. Nothing was sent, as it is someone other than the test contact (8c48eb9) |
| B10 open in LinkedIn | PASS | Same conversation id, right account, one new tab (0314a20) |
