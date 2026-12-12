# Newsletter dispatch recovery

- Reuse the compiled SES template across all send groups in a chunk. A local omission and its notification now commit together, with a deterministic ID for that batch. A mixed response still releases explicit refusals for retry even if storing a different acceptance fails.

- A database reservation precedes every SES newsletter request. For Ghost's 24-hex email IDs it covers one normalized recipient across all chunks of one campaign and site. Test mode, previews without an ID, and other IDs use the internal batch scope. Existing rows still protect retries of their original batch.
- Positive results are persisted in a batch transaction. An interrupted write is retried locally only. A matching SES notification can also confirm the reservation and restore a missing message, using the opaque `proxyDispatch` tag, site, campaign and recipient. Recovery stores the destination and SES ID, not the personalized payload.
- Definite 4xx rejections (except 408) and individual rejection results release just the rejected reservations. Missing results, transport errors, and unknown outcomes do **not** release them. The newsletter SDK does not retry POSTs automatically. SQS redelivery retries unreserved recipients and defers unresolved claims to the configured dead-letter policy. This favors avoiding duplicate mail over automatic recovery of ambiguous sends; it is not an exactly-once guarantee.
- Install the additive Prisma migration before starting these workers. Back up the DB and drain the queues first. Do not mix with older senders: they cannot see reservations. Enable SES Send events on the configuration set and keep other delivery events enabled. No additional AWS actions are required.
- To check for unresolved reservations after five minutes, run this read-only query on the proxy DB:

```sql
SELECT newsletterBatchId, COUNT(*) AS unresolved, MIN(created) AS oldest
FROM NewsletterDispatch
WHERE confirmed = 0 AND created < UTC_TIMESTAMP() - INTERVAL 5 MINUTE
GROUP BY newsletterBatchId;
```

If rows persist, check event processing and the event DLQ, then compare the attempt IDs with provider events. A crash before submission can also leave a reservation. Do not expire reservations by age or replay an uncertain batch with an older image. Investigate before retrying or rolling back. The table contains one compact record per attempted recipient; keep it at least as long as submissions can be replayed.
