# Newsletter metrics and event polling

- Read and parse each campaign chunk once per page. Use a stable ID tie-breaker when SES events have the same timestamp; keep the Ghost/Mailgun payload, original events and offset parameters intact.
- Count unique messages per event type, not raw events. Local suppressions are shown separately from real messages and do not inflate send activity or bounce rates.
- A delivery supersedes earlier failures. Unresolved delivery delays are reported separately. A Bounce is a subset of failures, not a synonym for all failed notifications. This changes dashboard totals even for old campaigns; no stored events are modified.
- Shared overview counters may lag by 15 seconds. Batch-specific metrics are read on demand. No new indexes, migrations or payload deletions.
