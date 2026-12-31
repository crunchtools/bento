Fixed
A read/unread or star/unstar flip now travels the live change feed, so a mark made on one open Bento page shows on another within a sync tick. These flips previously wrote only the flag (or, for a star, only the label) without advancing the thread's change instant, so a second device stayed stale until a full reload; they now bump it the same way an archive or trash already does.
