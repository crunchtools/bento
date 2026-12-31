Changed
Groundwork for Slack message search: the Slack history-search routine now returns its matched messages to the caller instead of filing them into the inbox inline, so the same search can later power an on-demand lookup without writing anything away. No change to how backfill fills the inbox.
