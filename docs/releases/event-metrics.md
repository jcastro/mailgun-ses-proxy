# Newsletter metrics and event polling

- Read and parse each campaign chunk once per page. Use a stable ID tie-breaker when SES events have the same timestamp; keep the Ghost/Mailgun payload, original events and offset parameters intact.
- Count unique messages per event type, not raw events. Local suppressions are shown separately from real messages and do not inflate send activity or bounce rates.
- A delivery supersedes earlier failures. Unresolved delivery delays are reported separately. A Bounce is a subset of failures, not a synonym for all failed notifications. This changes dashboard totals even for old campaigns; no stored events are modified.
- Shared overview counters may lag by 15 seconds. Batch-specific metrics are read on demand. No payloads are deleted or rewritten.
- Two additive InnoDB migrations cover the activity window (`created, messageId`) and unique events (`type, messageId`). They request online builds explicitly, so unsupported engines fail instead of silently falling back to a table copy. Run outside a send, with a verified backup and room for the indexes and temporary sort files. Metadata locks and disk I/O are still possible; check long-running transactions first.
