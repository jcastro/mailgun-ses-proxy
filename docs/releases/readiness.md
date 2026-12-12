# Proxy readiness and log privacy

- GET /healthcheck now responds with HTTP 503 when a database query fails or takes over two seconds, or when a configured queue worker stops polling. The response still contains only timestamp and status. Concurrent probes share one outstanding query; results are cached for two seconds.
- Three consecutive failed polls, delete failures or batches consisting entirely of thrown errors report unavailable. A successful poll restores the worker status. A normal per-message retry is not a poll failure. In-flight work gets its configured visibility timeout plus grace, not the shorter receive timeout.
- The check does not send mail, inspect queue contents or require new AWS permissions. It is not a substitute for queue-depth, oldest-message, delivery or SES account alarms. Do not automatically restart the proxy based on one failed check.
- Avoid logging recipient fields, transactional payloads and raw SDK errors. Successful individual events move to debug; keep counts, identifiers and error codes. No changes to stored notification payloads.
