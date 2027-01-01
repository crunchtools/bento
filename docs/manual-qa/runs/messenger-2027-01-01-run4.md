# Manual QA run: Messenger, 2027-01-01 (run 4)

- Build: B9 was re-run on a6c7d68 or later, as named by Josui Prime. The other nine rows are copied from run 3 and were not re-run: they ran on 13fe23b, except B3 step 2 and B5 step 1, which ran on 7a643b8. The server reports only 0.9.0, not a commit, so no commit here was checked independently.
- Extension: 0.9.0 installed and connected, as reported by Bento. I did not reload it. The version number is the same as in run 3, so it doesn't show whether Chrome is running the extension that has the search fix.
- Run by: Dolza 1 - Max, through Claude in Chrome, 07:08 to 07:15 local time
- Script: the single script (seat copy of the framework, 2027-01-01)
- Nothing was sent and nothing was deleted.

**Result: 9 pass (copied from run 3), 1 fail (B9, fresh). Basic 9/10, so Messenger is not Basic-supported on this run.**

| Case | Result | Build | Evidence |
|---|---|---|---|
| B1 | pass | 13fe23b (run 3) | Each message arrived once, unread, in the right conversation |
| B2 | pass | 13fe23b (run 3) | Read and unread matched on both sides, conversation open and closed |
| B3 | pass (exception) | 13fe23b; step 2 on 7a643b8 (run 3) | Archive and back work; Bento warns before a delete, and cancelling left the chat alone |
| B4 | pass (exception) | 13fe23b (run 3) | Label added and removed from the inbox and from search results |
| B5 | pass (exception) | 13fe23b; step 1 on 7a643b8 (run 3) | Each Compose send arrived once, all to the self-chat |
| B6 | pass | 13fe23b (run 3) | Reply, normal message and forward each landed once; line breaks kept |
| B7 | pass | 13fe23b (run 3) | Only the changed emoji remained on both sides |
| B8 | pass | 13fe23b (run 3) | Picture and file each shown once and opened |
| B9 | fail | a6c7d68 or later (this run) | Three searches, two phrases: each time Bento said it couldn't search Messenger, and brought nothing back from it |
| B10 | pass | 13fe23b (run 3) | Opened the exact conversation in the right account |

The step-by-step evidence and stand-ins for the nine copied rows are in run 3. Run 3's table showed B4 as a plain pass; it is marked here because run 3 lists the B4 exception as used.

## The B9 failure

| Search | Phrase | What Bento said about Messenger | Messenger results in Bento |
|---|---|---|---|
| 1 | first | "Couldn't search Messenger: the search didn't work on its page. Search again in a minute." | 0 of 160 |
| 2, a repeat | first | the same | 0 of 160 |
| 3 | second | the same | 0 of 104 |

- Both phrases are two-word place names, picked from Messenger's results list without opening the conversations listed there.
- The second phrase is the firm one: Messenger's list shows those exact words in a group message from 38 weeks ago. Bento holds 39 messages of that group, and none contains the phrase.
- For the first phrase Messenger lists matches 3 to 6 years old but shows only counts, so the exact wording was not seen.
- Each search ran for more than half a minute before failing. My own Messenger tab was on its Chats page with an empty search box. I watched it for most of searches 2 and 3 and nothing was typed there, so Bento was probably using another Messenger tab, which I can't see.
- This is a different failure from run 3, where Bento showed Messenger as searched and found nothing. Now it says plainly that it could not search. The cause is not known: the live code is not on GitHub or in this seat's checkouts, so I could not read it.
- Opening the old message and replying were not reached.

## Exceptions used (in the copied rows)

- B4: "Those platforms have no labels, so a label lives in Bento only. Passes when Bento adds and removes it and it survives a reload." (Scott, 2027-01-01)
- B3 step 2, B5 step 1: "No deletes (Scott, 2027-01-01). B3 step 2 passes when Bento asks first and says the delete cannot be undone; the runner then cancels. B5 step 1 uses Compose to the owner's existing self-conversation as the new-conversation target." (Scott, 2027-01-01)

## Other findings

1. Bento still stores the text of Messenger's search results as if it were messages (finding 4 in run 3). It now holds 31 conversations showing "N matched messages", 23 of them marked as in the inbox. My own searches in Messenger probably added some.
2. During search 3 a Messenger group appeared in Bento's results, then was gone when the search ended. Its stored messages don't contain the phrase. Most likely Bento had briefly stored the results list I had open in Messenger, so I did not count it as found.
3. In the same three searches Bento also could not search Slack ("its tab didn't answer") or Google Messages ("the search didn't work on its page").

## State left behind

- While looking for a phrase I opened one old group in Messenger, one the owner has already left. It was not used for the test.
- I opened the self-chat in Bento, which marked it read.
- The "N matched messages" conversations are still in Bento.
- Both of my tabs are closed.
