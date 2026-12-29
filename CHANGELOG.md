# Changelog

All notable changes are tracked through GitHub Releases.

## 2.3.1 - 2026-12-29

- Filter custom newsletter tags by exact membership before offsets and page limits. Subjects, HTML and partial matches no longer count as tags. Leave the default Ghost feed on its fast path.
- Validate dashboard page sizes and offsets, stabilize ordering and support independent error pages via `errorPage` and `errorLimit` (50 by default, 100 maximum). Keep `errors.data` and `errors.total`.
- No new migration since 2.3.0. When upgrading from 2.2.x, follow the [2.3.0 upgrade and rollback checklist](https://github.com/jcastro/mailgun-ses-proxy/blob/v2.3.1/docs/releases/2.3.0.md) for the additive schema change, queue receipts and sending safeguards.

## 2.3.0 - 2026-12-29

- Detect repeated sender failures across idle polls, drain current work on shutdown, stop scheduling on account/configuration pauses and bound rejection writes to a single group.
- Enforce a process-wide rolling recipient budget across Ghost batches and individual fallback. Hold ambiguous SES responses for reconciliation rather than silently permitting another send.
- Skip recipients newly suppressed by the local event worker during a running batch, including work waiting for SES quota. Keep uncommitted changes and other sites isolated.
- Validate Ghost forms before enqueue, protect one-click unsubscribe links, distinguish topic changes from global unsubscribes and treat template failures as internal diagnostics. Carry an event cursor alongside numeric offsets.
- Track exact Ghost fragment retries and SQS receipts. Read small metadata projections for new batches, with bounded legacy fallback. Usage responses now distinguish sent and locally suppressed records.
- Never ask the caller to retry a confirmed transactional send just because local recording failed. Do not retain transactional HTML or subjects by default. Split build/runtime images and run lint in CI.
- **Upgrade:** Back up MySQL and Compose, drain both queues and stop older workers before starting the new image. An additive migration adds three nullable columns and a unique index to NewsletterBatch. No historical replay, backfill, IAM changes or suppression changes. See [upgrade and rollback](https://github.com/jcastro/mailgun-ses-proxy/blob/v2.3.0/docs/releases/2.3.0.md).

## 2.2.2 - 2026-12-28

- Keep SES `DeliveryDelay` notifications as informational `delayed` events in the dashboard, not failures in Ghost's event feed. Count each unresolved message once. A later delivery or bounce supersedes its delays.
- **Upgrade:** Back up MySQL, drain queues and stop older workers before starting the new image. The data migration reclassifies only existing SES delays stored as `failed`. It preserves raw payloads, timestamps, IDs and suppressions. No configuration change, email replay or Ghost database update is needed. See [operations](https://github.com/jcastro/mailgun-ses-proxy/blob/v2.2.2/docs/operations.md#delivery-delays).

## 2.2.1 - 2026-12-25

- Read newsletter metadata in bounded groups, stream unresolved failure counts across pages and share pending dashboard requests. Avoid retaining mail payloads and slow task listeners in the queue.
- Parse fewer notification envelopes, render recipient values literally in a single pass and deduplicate unsubscribe headers irrespective of case.
- Avoid unnecessary reads and transactions for ordinary events. Keep suppression updates atomic and distinguish duplicate deliveries from unrelated unique constraint errors.
- Reuse one Prisma pool across the production server and dashboard. Preserve driver error codes and return a generic 503 instead of internal error details when the events API fails.
- Update Vite to the patched 7.3 line and override Prisma 7.10.1's pinned mysql2 with 3.25.0. Add [reproducible synthetic workloads](https://github.com/jcastro/mailgun-ses-proxy/blob/v2.2.1/tests/README.md#synthetic-proxy-workloads).
- **Upgrade from 2.2.0:** No new migrations or configuration changes. Check backups and drain both queues, then replace only the proxy. Verify readiness, authenticated events and dashboard statistics before the next campaign. Keep the prior image for rollback.

## 2.2.0 - 2026-12-12

- **Upgrade:** Back up MySQL and deployment configuration, drain the queues and stop older senders before migrating. This release adds a dispatch table and two online InnoDB indexes. Check free disk and temporary space first. See the [upgrade and rollback guide](https://github.com/jcastro/mailgun-ses-proxy/blob/v2.2.0/docs/releases/2.2.0.md).
- Reserve newsletter recipients before contacting SES and recover interrupted writes from matching events. Retry explicit refusals separately; hold uncertain attempts for confirmation instead of blindly resending. Save local omissions and their events together. Reuse compiled bulk templates. (#13)
- Update locked dependencies including Next.js, Prisma and cross-spawn. Keep the existing audit gate enabled. (#14)
- Load newsletter bodies once per batch per event page. Count unique message events, distinguish local skips and unresolved delays from bounces, and order simultaneous events consistently. (#15)
- Return HTTP 503 on database failure or stalled configured workers. Limit private mail data in logs and test SQS outage recovery in Docker. (#16)

## 2.1.17 - 2026-11-03

- Update Next.js from 16.3.4 to 16.4.4 and its locked Sharp dependency to 0.35.5, including matching native binaries. These versions resolve the reported critical Next.js advisories and the vulnerable image-rendering dependency.
- Update the bundled Vitest toolchain to 4.1.12, removing its additional critical UI-server advisory and the reported mocker advisories. Keep its Vite dependency on the patched 7.3.7 release line instead of introducing a Vite major-version upgrade.
- Add regression checks for the patched framework/image dependency versions and matching Next.js compiler packages. CI now rejects known critical vulnerabilities before building or publishing an image.
- Preserve the SES-managed header fix from 2.1.16. Sending behavior, authentication, subscriptions, suppression rules, rate limits, queues, and the database schema are unchanged.
- This is not an all-dependencies security clearance: other high/moderate dependency advisories remain outside this focused update. Details and controlled deployment checks are in `docs/releases/2.1.17.md`.

## 2.1.16 - 2026-11-02

- Filter SES-managed headers, including Ghost's `Message-Id`, out of custom headers in both single-recipient and bulk sends. This prevents `BadRequestException: Header <Message-Id> is not supported` from blocking newsletters.
- Preserve reply-to handling, unsubscribe links, one-click unsubscribe, recipient personalization, event tags, and allowed custom headers.
- Add case-insensitive regression tests for all newly filtered SES-managed headers across single and bulk requests.
- No database migrations or queue resets are required. Existing queued batches are processed with the corrected filter after updating. Recovery notes are in `docs/releases/2.1.16.md`.

## 2.1.15 - 2026-09-02

Upgrade notes: configure and monitor SQS dead-letter queues first, preserve a database backup, and review dashboard provisioning/HTTPS requirements. No automatic deployment is performed. Remaining delivery and dependency limitations are documented in `docs/releases/2.1.15.md`.

- Retain failed newsletter batches for SQS redrive/DLQ instead of deleting them after three deliveries. Require a monitored dead-letter queue before deploying.
- Reject CC/BCC newsletter destinations before enqueueing and revalidate old queued payloads; per-recipient suppression, metrics and rate accounting must cover every actual destination.
- Stream newsletter personalization through a bounded send window and defer large HTML/text substitution for SES bulk sends, reducing peak memory for 5,000+ recipients.
- Prevent fractional concurrency values below one from stalling the task queue.
- Keep recipient-weighted rate limiting active even for rates of 1,000 or more; release completed task payload references promptly and drain accepted work before returning a retry on producer failure.
- Refresh supported runtime dependencies, including Next.js security patches; Docker now installs the same npm lockfile tested in CI instead of a separate Bun dependency graph.
- Build and smoke-test the Docker image with an isolated MySQL database on every pull request, without publishing it.
- Close extension-based API authentication bypasses and verify dashboard JWT signatures at the shared request boundary.
- Remove default dashboard credentials and public credential replacement; require explicit provisioning and operator-only legacy recovery. Add bounded login throttling and secure production cookies.
- Preserve existing password hashes and signing-secret bytes; support Unicode session names and reject malformed/expired sessions.
- Return 503 for newsletter queue/database outages and keep 400 for invalid input; redact internal error messages from send APIs.
- Replace ineffective dashboard configuration writes with an authenticated, read-only view of the actual deployment variable names. Existing database settings are retained but unused.

- Commit SES event storage and suppression changes atomically, so redelivery cannot count the same transient bounce twice.
- Keep complaint/permanent-bounce suppressions active when a delayed transient bounce arrives; use atomic failure increments.
- Deduplicate SNS redeliveries using their SNS notification ID without collapsing legitimate repeated opens and clicks. Raw delivery retains SQS identity.
- Retry known-message events after database outages instead of deleting them solely because their receive count is high. Configure SQS dead-letter queues for persistent failures.
- Add real MySQL integration tests to pull-request CI.

## 2.1.14 - 2026-06-01

- Added a timeout around each SQS long-poll request so event workers recover if an AWS SDK receive call hangs.
- Recreated the SQS receive command on every poll cycle instead of reusing a single command object indefinitely.
- Added explicit warning logs when an SQS poll times out and is retried.

## 2.1.13 - 2026-05-10

- Added SES tag normalization to event parsing so processors can distinguish Ghost newsletter events from unrelated SMTP traffic.
- Changed the newsletter event worker to discard non-Ghost-newsletter SES events without retrying or logging them as orphaned records.
- Added regression coverage for direct SMTP events, such as Discourse notification emails, sharing the same SES event queue.

## 2.1.12 - 2026-04-30

- Reduced warning noise from stale SES event notifications whose local message row no longer exists.
- Added `EVENT_MISSING_PARENT_RETRY_SECONDS` and `EVENT_MAX_RETRIES` tuning knobs for event queue retry behavior.
- Added regression coverage for stale orphan event cleanup.

## Release process

Create a version tag with one of:

```bash
npm run release:patch
npm run release:minor
npm run release:major
```

Pushing a `v*` tag runs tests, builds the Docker image, publishes these image tags, and creates a GitHub Release with generated notes:

- `ghcr.io/jcastro/mailgun-ses-proxy:<version>`
- `ghcr.io/jcastro/mailgun-ses-proxy:latest`

## 2.1.11 - 2026-04-29

- Treat the transactional SES event queue as optional at startup, logging its absence as informational instead of warning noise.
- Keeps warnings reserved for missing required newsletter queues and real processing problems.

## 2.1.10 - 2026-04-28

- Downgraded stale SES event discard logging from error to warning, because deleting an event after the retry budget is expected recovery behavior.
- Updated the GitHub release workflow so future release notes include the matching `CHANGELOG.md` section automatically.

## 2.1.9 - 2026-04-28

- Changed SES event processing so events whose parent message is missing are retried quietly and then discarded after the retry budget, avoiding noisy SQS retry loops after restores or database retention cleanup.
- Added regression coverage for stale SES event handling.
- Updated Docker docs to recommend Docker's official Engine repository and Compose plugin, with backup guidance before replacing distro Docker packages.

## 2.1.8 - 2026-04-28

- Added a detailed Amazon SES production-access request template based on a real approved Ghost migration use case.

## 2.1.7 - 2026-04-28

- Added a Docker Compose update helper that detects Compose v1/v2 and works around the legacy `docker-compose` v1 `ContainerConfig` recreate bug.
- Changed the default Compose deployment to use the published GHCR image instead of trying to build locally.
- Added a separate `docker-compose.dev.yaml` override for source builds.
- Updated deployment and operations docs with the safe update flow.

## 2.1.6 - 2026-04-28

- Added step-by-step setup documentation for Ghost, Amazon SES, Cloudflare DNS, IAM, Docker deployment, operations, and Mailgun migration.
- Added a quickstart guide for first-time users.
- Added least-privilege IAM examples for proxy runtime and CloudWatch alarm setup.
- Updated GitHub Actions so version tags build and publish the matching GHCR image before creating the release.

## 2.1.5 - 2026-04-28

- Added local suppression handling for SES complaints, permanent bounces, and repeated transient bounces.
- Skips locally suppressed recipients before calling SES and emits Mailgun-compatible failed events for Ghost analytics.
- Added database migration and regression coverage for suppression behavior.

## 2.1.4 - 2026-04-28

- Lowered default newsletter throughput settings so new deployments stay safely below common SES send-rate quotas.
- Reduced default SES bulk recipient batch size to avoid large recipient bursts on accounts with low `MaxSendRate`.
- Documented SES open tracking versus click link rewriting for Ghost newsletter deliverability.
- Added `ses:SendBulkEmail` to the sample least-privilege IAM policy.

## 2.1.3 - 2026-04-27

- Extended SES bulk-send fallback detection to cover `SendBulkTemplatedEmail` authorization errors.
- Switched the release workflow to CI plus GitHub Releases only; Docker images are now built and pushed locally to GHCR.
- Updated Docker publishing docs for local `linux/amd64` image builds.

## 2.1.2 - 2026-04-27

- Added fallback from SES `SendBulkEmail` to individual `SendEmail` calls when the runtime IAM user lacks bulk-send permission.
- Fixed newsletter error persistence to use the internal batch id, so failed recipients can be recorded reliably.
- Added regression tests for bulk-permission fallback and failure recording.

## 2.1.1 - 2026-04-27

- Added Ghost/Mailgun-compatible newsletter analytics backed by SES events.
- Added Mailgun-like event fields for delivery, opens, clicks, bounces, complaints, unsubscribes, and send errors.
- Added dashboard metrics for newsletter batches and event inspection.
- Optimized large newsletter batch sending and SES/SQS API usage.
- Added Docker/GHCR publishing and public deployment documentation.
