# Manual QA: Gmail

25 cases, most important first. Read the [README](README.md) first: it covers when to run this, the safety rules and how to report.

Cases marked **write** send something or change something in the account.

## Before you start

- Send only to yourself. Every write case uses mail you sent yourself, except GL-21, which uses a mail that is already junk.
- GL-08 also needs a second address you own.
- Cover both accounts, work and personal, and note which one each verdict came from. Write "work" or "personal", never the address.
- Delete moves mail to Trash. Never empty Trash.

## Core (weight 5): every day, data at stake

### GL-01: New mail arrives in the right account (**write**)
**Action:** read

1. Send yourself one mail to the work account and one to the personal account.
2. Watch Bento's inbox.

**Pass when:** Within a minute each appears once, under its own account, unread, with the right sender and time.

### GL-02: Reply (**write**)
**Action:** reply

1. Open a mail you sent yourself in Bento.
2. Reply, write a body, and Send.

**Pass when:** Gmail sends one reply in that thread with the whole body; no 'body did not land in the compose' error.

### GL-03: Compose a new mail to yourself (**write**)
**Action:** new_message

1. Press Compose, pick an account, address it to yourself, write a subject and body, Send.

**Pass when:** It arrives once in that account's inbox from the right sender, with the subject and body intact.

### GL-04: No misfiles across accounts
**Action:** read

1. Use both accounts for 30 minutes.
2. Compare several threads in Bento with Gmail.

**Pass when:** Every mail sits in its own account and thread, once. Nothing from the work account shows under personal or the reverse.

### GL-05: Archive (**write**)
**Action:** archive

1. Archive a mail you sent yourself, from Bento.

**Pass when:** It leaves the inbox in Gmail and Bento within a minute and is findable in All Mail.

### GL-06: Unread counts match
**Action:** read

1. Compare each account's unread count in Bento with Gmail's.

**Pass when:** The counts match within a minute of any change.

### GL-07: A failed send says so and keeps the draft (**write**)
**Action:** reply

1. Send to yourself while Gmail can't take it (for example, with the account's Gmail tab closed long enough to time out).

**Pass when:** Bento marks it Not sent with Retry, Edit and Dismiss, and the draft is still there to resume; nothing claims it sent.

## Important (weight 3)

### GL-08: Reply all (**write**)
**Action:** reply

1. On a mail to you and one other address you own, use Reply all.

**Pass when:** Every original recipient is on the reply, the thread stays the same, and it sends once.

### GL-09: Forward (**write**)
**Action:** reply

1. Forward a mail you sent yourself, to yourself.

**Pass when:** It arrives as a forward with the original quoted and any attachments carried.

### GL-10: Delete to Trash (**write**)
**Action:** delete

1. Delete a self-sent mail from Bento.

**Pass when:** It moves to Trash in Gmail and Bento; nothing is permanently deleted.

### GL-11: Mark read and unread (**write**)
**Action:** mark_read

1. Mark a self-sent thread unread from Bento, then read.

**Pass when:** Gmail shows it unread, then read, within a minute each.

### GL-12: Star and unstar (**write**)
**Action:** label

1. Star a self-sent thread from Bento, then unstar it.

**Pass when:** The star appears and clears in Gmail within a minute.

### GL-13: Apply and remove a label (**write**)
**Action:** label

1. Add a label to a self-sent thread from Bento, then remove it.

**Pass when:** Gmail shows the label, then drops it; the thread stays in place otherwise.

### GL-14: Threads grouped right
**Action:** read

1. Open a long thread with replies from several people.

**Pass when:** All replies sit in one thread in order, matching Gmail's conversation view; unrelated mails with the same subject aren't merged.

### GL-15: Drafts save and resume (**write**)
**Action:** reply

1. Start a reply in Bento to a mail you sent yourself, close it, reopen it from Drafts.
2. Discard the draft when you're done.

**Pass when:** The draft comes back with its body, recipients and thread, and Gmail shows the same draft.

### GL-16: Survives an extension reload
**Action:** read

1. Reload the Bento extension, then keep using Bento and Gmail.

**Pass when:** New mail keeps arriving, sends work, and nothing is duplicated.

### GL-17: Search
**Action:** read

1. Search Bento for a sender and a subject word you know exist.

**Pass when:** The matching threads come back from the right accounts.

## Edge cases (weight 1)

### GL-18: Attachments shown
**Action:** open_attachments

1. Open a mail with a PDF and an image.

**Pass when:** Each attachment shows with its name and opens or downloads correctly.

### GL-19: Open in Gmail
**Action:** trust

1. In a Bento thread, use Open in Gmail.

**Pass when:** Gmail opens on that exact thread in the right account.

### GL-20: Snooze (**write**)
**Action:** snooze

1. Snooze a self-sent mail for a short time from Bento.

**Pass when:** It leaves the inbox and returns when due, in both Bento and Gmail.

### GL-21: Report spam (**write**)
**Action:** spam

1. Pick a mail that is plainly junk and mark it as spam from Bento.

**Pass when:** It moves to Spam in Gmail and Bento's Spam view, and leaves the inbox.

### GL-22: Categories and tabs
**Action:** read

1. Compare Bento's Primary, Promotions and Updates with Gmail's tabs.

**Pass when:** Each mail sits in the same tab as in Gmail.

### GL-23: Controls are honest
**Action:** trust

1. Hover every toolbar button on a Gmail thread.

**Pass when:** Every control works; anything not wired (for example Add to tasks) is greyed out with a reason.

### GL-24: Undo after archive or delete (**write**)
**Action:** unarchive

1. Archive a self-sent mail from Bento and press Undo on the toast.

**Pass when:** It returns to the inbox in Gmail and Bento.

### GL-25: Message text and addresses never logged
**Action:** trust

1. After a session, read Bento's server log and the extension's diagnostics.

**Pass when:** No message text or email addresses appear anywhere; diagnostics are counts and codes only.
