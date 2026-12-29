import { TaskQueue } from "@/lib/task-queue"
import { MailgunMessage } from "@/types/mailgun"
import { SendBulkEmailCommand, SendEmailCommand } from "@aws-sdk/client-sesv2"
import { Message, SendMessageCommand } from "@aws-sdk/client-sqs"
import { InputError } from "@/lib/input-error"
import {
    buildBulkTemplate,
    type BulkTemplate,
    getRecipientAddresses,
    PreparedEmail,
    prepareBulkEmailRequest,
    preparePayloadIterator,
    validateRecipientVariables,
} from "../lib/core/aws-utils"
import { safeStringify } from "../lib/core/common"
import { normalizeEmailAddress } from "../lib/core/email-address"
import logger from "../lib/core/logger"
import { bulkSize, classifyEntry, explicitRejection, SendPolicy, type Entry } from "./aws/send-policy"
import { QUEUE_URL, sesNewsletterClient, sqsClient } from "./aws/awsHelper"
import { SuppressionWatch } from "./active-suppressions"
import {
    Acceptance, confirmDispatches, deliveryKey, DISPATCH_TAG, releaseRejected, reserveDispatches,
} from "./database/dispatch"
import {
    createNewsletterBatchEntry,
    markBatchQueued,
    saveLocalSuppression,
    createNewsletterErrors,
    getActiveSuppressedRecipients,
    getNewsletterSentRecipients,
    getNewsletterContent,
    shouldPersistNewsletterFormattedContents,
} from "./database/db"

const log = logger.child({ service: "service:newsletter-service" })
const PERSIST_FORMATTED_CONTENTS = shouldPersistNewsletterFormattedContents()
const DEFAULT_RATE_LIMIT = 10
const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_BULK_SEND_SIZE = 10

function getPositiveNumber(value: unknown, fallback: number) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function getBoolean(value: unknown, fallback: boolean) {
    if (value === undefined || value === null || value === "") return fallback
    const normalized = String(value).trim().toLowerCase()
    if (["1", "true", "yes", "on"].includes(normalized)) return true
    if (["0", "false", "no", "off"].includes(normalized)) return false
    return fallback
}

function getBulkSendSize(value: unknown) {
    const parsed = Math.floor(Number(value))
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_BULK_SEND_SIZE
    return Math.min(50, parsed)
}

function normalizeRecipientList(value: unknown) {
    const values = Array.isArray(value) ? value : [value]
    return values
        .flatMap((item) => String(item || "").split(","))
        .map((item) => item.trim())
        .filter(Boolean)
}

export function validateNewsletterMessage(message: MailgunMessage) {
    if (!message || typeof message !== "object") throw new InputError("Message body is empty or invalid.")
    for (const [key, value] of Object.entries(message)) {
        if (["cc", "bcc", "h:cc", "h:bcc"].includes(key.trim().toLowerCase()) && normalizeRecipientList(value).length) {
            throw new InputError("CC/BCC are not supported for newsletters; use individual to recipients.")
        }
    }
    if (!String(message.from || "").trim()) throw new InputError("from is required")
    const receivers = getRecipientAddresses(message)
    if (!receivers.length) throw new InputError("to is required")
    if (!String(message.subject || "").trim()) throw new InputError("subject is required")
    if (!String(message.html || "").trim() && !String(message.text || "").trim()) {
        throw new InputError("html or text content is required")
    }
    return { receivers, variables: validateRecipientVariables(message, receivers) }
}

function getPreparedToEmail(prepared: PreparedEmail) {
    return prepared.request.Destination?.ToAddresses?.join() || ""
}

function getPreparedRecipientData(prepared: PreparedEmail) {
    const toEmail = getPreparedToEmail(prepared)
    return {
        toEmail,
        recipientData: JSON.stringify({ toEmail, variables: prepared.recipientVariables }),
        formattedContents: PERSIST_FORMATTED_CONTENTS ? safeStringify(prepared.request) : "",
    }
}

// ─── Public API ──────────────────────────────────────────────

/**
 * Saves a newsletter batch to the DB and enqueues it to SQS for background processing.
 */
export async function addNewsletterToQueue(message: MailgunMessage, siteId: string) {
    validateNewsletterMessage(message)

    const { id, queueMessageId } = await createNewsletterBatchEntry(siteId, message)
    if (queueMessageId) return { batchId: message["v:email-id"], messageId: queueMessageId }
    const response = await sqsClient().send(new SendMessageCommand({
        QueueUrl: QUEUE_URL.NEWSLETTER,
        MessageBody: String(id),
        MessageAttributes: {
            siteId: { DataType: "String", StringValue: siteId },
            from: { DataType: "String", StringValue: message.from },
        },
    }))

    if (response.MessageId) {
        try {
            await markBatchQueued(id, response.MessageId)
        } catch (err) {
            // SQS accepted it. Do not ask Ghost to publish the same work again.
            log.error({ err, batchId: id }, "SQS accepted batch but saving receipt failed")
        }
    }
    log.info({ batchId: message["v:email-id"], messageId: response.MessageId }, "newsletter queued to SQS")
    return { batchId: message["v:email-id"], messageId: response.MessageId }
}

/**
 * Processes a single SQS message: validates, sends all emails, handles retries.
 *
 * Retry strategy:
 *  - On success → message is deleted from SQS
 *  - On partial failure → message stays in SQS for re-delivery;
 *    already-sent recipients are skipped via idempotency check
 *  - Persistent failures remain retryable for the SQS redrive policy/dead-letter queue.
 */
export async function validateAndSend(message: Message, signal?: AbortSignal) {
    const batchId = message.Body
    const siteId = message.MessageAttributes?.["siteId"]?.StringValue
    const from = message.MessageAttributes?.["from"]?.StringValue

    if (!batchId || !siteId || !from) {
        log.error({ messageId: message.MessageId }, "invalid or incomplete SQS message, discarding")
        return "delete" as const
    }

    const receiveCount = parseInt(message.Attributes?.ApproximateReceiveCount || "0")
    const watch = new SuppressionWatch(siteId)

    try {
        await processBatch(siteId, batchId, watch, signal)
        return "delete" as const
    } catch (e) {
        // Leave the message in SQS — it will be re-delivered after the visibility timeout.
        // On retry, already-sent recipients are skipped via the idempotency check.
        log.error({ err: e, batchId, receiveCount }, "batch processing failed, will retry")
        return "retry" as const
    } finally {
        watch.close()
    }
}

// ─── Internal: Batch Processing ──────────────────────────────

/**
 * Loads a newsletter batch from the DB and sends all emails via a rate-limited concurrent queue.
 * Throws if any recipients fail, so the SQS message is kept for retry.
 */
async function processBatch(siteId: string, newsletterBatchId: string, watch: SuppressionWatch, signal?: AbortSignal) {
    const contents = await getNewsletterContent(newsletterBatchId, siteId)
    if (!contents) {
        throw new Error(`Newsletter batch not found: ${newsletterBatchId}`)
    }
    const recipients = validateNewsletterMessage(contents)

    const emailBatchId = contents["v:email-id"]
    const alreadyQueuedOrSent = await getNewsletterSentRecipients(newsletterBatchId)
    const rateLimit = getPositiveNumber(process.env.RATE_LIMIT, DEFAULT_RATE_LIMIT)
    const maxConcurrent = getPositiveNumber(process.env.MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT)
    const template = getBoolean(process.env.SES_BULK_SEND_ENABLED, true) ? buildBulkTemplate(contents) : null
    const bulkEnabled = template !== null
    const bulkSendSize = bulkEnabled
        ? bulkSize(rateLimit, getBulkSendSize(process.env.SES_BULK_SEND_SIZE)) : 1
    const queue = new TaskQueue({ rateLimit, maxConcurrent })
    const policy = new SendPolicy(rateLimit, () => queue.clear(), signal)
    policy.check()
    const suppressedRecipients = await getActiveSuppressedRecipients(
        siteId,
        recipients.receivers
    )

    let queuedCount = 0
    let skippedCount = 0
    let emailCount = 0
    let pendingBulkBatch: PreparedEmail[] = []
    const pendingTasks = new Set<Promise<void>>()
    const maxPendingTasks = Math.max(2, Math.floor(maxConcurrent) * 2)
    let resumeProducer: (() => void) | undefined
    let settledTasks = 0
    let failedTasks = 0

    const enqueuePreparedBatch = async (batch: PreparedEmail[]) => {
        if (!batch.length) return

        queuedCount += batch.length
        const task = queue.enqueue(
            () => sendPreparedBatch(contents, batch, newsletterBatchId, watch, emailBatchId, template, policy),
            emailBatchId,
            batch.length
        ).then(() => { settledTasks++ }, () => { settledTasks++; failedTasks++ })
        pendingTasks.add(task)
        // A single producer needs only one wake-up. Repeated Promise.race calls
        // would attach a new listener to the slowest SES request on every batch.
        void task.then(() => {
            pendingTasks.delete(task)
            resumeProducer?.()
            resumeProducer = undefined
        })
        if (pendingTasks.size >= maxPendingTasks) {
            await new Promise<void>(resolve => { resumeProducer = resolve })
        }
    }

    const startedAt = performance.now()
    log.info({ siteId, emailBatchId, bulkEnabled, bulkSendSize, maxPendingTasks }, "processing newsletter batch")
    try {
        for (const prepared of preparePayloadIterator(contents, siteId, { ...recipients, deferContent: bulkEnabled })) {
            policy.check()
            emailCount++
            const toEmail = normalizeEmailAddress(getPreparedToEmail(prepared))
            if (!toEmail || alreadyQueuedOrSent.has(toEmail)) {
                skippedCount++
                continue
            }

            alreadyQueuedOrSent.add(toEmail)
            const suppression = watch.updates.get(toEmail) ?? suppressedRecipients.get(toEmail)
            if (suppression) {
                watch.skipped++
                await recordSuppressedRecipient(prepared, suppression, newsletterBatchId, siteId, emailBatchId)
                continue
            }

            if (bulkSendSize > 1) {
                pendingBulkBatch.push(prepared)
                if (pendingBulkBatch.length >= bulkSendSize) {
                    await enqueuePreparedBatch(pendingBulkBatch)
                    pendingBulkBatch = []
                }
            } else {
                await enqueuePreparedBatch([prepared])
            }
        }

        await enqueuePreparedBatch(pendingBulkBatch)
    } finally {
        // Never let accepted work outlive a failed producer and overlap the next SQS delivery.
        await Promise.all(pendingTasks)
        await queue.waitUntilFinished()
    }

    log.info({
        emailCount,
        queuedCount,
        skippedCount,
        suppressedCount: watch.skipped,
        bulkEnabled,
        bulkSendSize,
        emailBatchId
    }, "newsletter batch preparation completed")

    log.info({
        sent: settledTasks - failedTasks,
        failed: failedTasks,
        countUnit: "send-tasks",
        skipped: skippedCount,
        suppressed: watch.skipped,
        durationMs: Math.round(performance.now() - startedAt),
    }, "newsletter batch completed")

    if (failedTasks > 0) {
        throw new Error(`${failedTasks} send tasks failed for ${queuedCount} recipients in batch ${emailBatchId}`)
    }
}

async function recordSuppressedRecipient(
    prepared: PreparedEmail,
    suppression: { reason: string, source: string, failureCount: number },
    newsletterBatchId: string,
    siteId: string,
    emailBatchId: string
) {
    const now = new Date()
    const { toEmail, recipientData, formattedContents } = getPreparedRecipientData(prepared)
    const messageId = `proxy-suppressed-${deliveryKey(siteId, emailBatchId, newsletterBatchId, toEmail, true)}`
    const diagnosticCode = `Proxy local suppression: ${suppression.reason}`

    const tags = {
        siteId: [siteId],
        batchId: [emailBatchId],
        "ghost-email": ["true"],
    }

    await saveLocalSuppression({
        notificationId: `proxy-suppressed-${messageId}`,
        type: "failed",
        messageId,
        timestamp: now,
        raw: JSON.stringify({
            eventType: "Bounce",
            mail: {
                messageId,
                timestamp: now.toISOString(),
                destination: [toEmail],
                tags,
            },
            bounce: {
                timestamp: now.toISOString(),
                bounceType: "Permanent",
                bounceSubType: "Suppressed",
                bouncedRecipients: [{
                    emailAddress: toEmail,
                    status: "5.7.1",
                    diagnosticCode,
                }],
            },
        }),
    }, { newsletterBatchId, toEmail, recipientData, formatedContents: formattedContents })

    log.warn({
        siteId,
        emailBatchId,
        reason: suppression.reason,
        source: suppression.source,
        failureCount: suppression.failureCount,
    }, "recipient skipped due to local suppression")
}

// ─── Internal: SES Send Helpers ──────────────────────────────

interface ClaimedRecipient {
    prepared: PreparedEmail
    id: string
}

function isBulkSendPermissionError(error: unknown) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
    return (status === undefined || status === 403) && error instanceof Error && error.name === "AccessDeniedException"
        && (error.message.includes("SendBulkEmail") || error.message.includes("SendBulkTemplatedEmail"))
}

async function sendPreparedBatch(
    contents: MailgunMessage,
    batch: PreparedEmail[],
    newsletterBatchId: string,
    watch: SuppressionWatch,
    emailBatchId: string,
    template: BulkTemplate | null,
    policy: SendPolicy,
) {
    policy.check()
    const { siteId } = watch
    const preview = getBoolean(contents["o:testmode"], false)
    const keys = batch.map(item => deliveryKey(siteId, emailBatchId, newsletterBatchId, getPreparedToEmail(item), preview))
    const { owned, pending } = await reserveDispatches(newsletterBatchId, keys)
    let claimed = batch.flatMap((prepared, index) => {
        const id = owned[index]
        return id ? [{ prepared, id }] : []
    })
    if (claimed.length) {
        let results: Entry[]
        let refund: () => void
        try {
            // A preference can change during reservation or pacing. After any
            // asynchronous omission write, check again before entering the SDK.
            for (;;) {
                refund = await policy.acquire(claimed.length)
                policy.check()
                if (!watch.updates.size) break
                const blocked = claimed.filter(({ prepared }) =>
                    watch.updates.has(normalizeEmailAddress(getPreparedToEmail(prepared))))
                if (!blocked.length) break
                refund()
                for (const { prepared } of blocked) {
                    const row = watch.updates.get(normalizeEmailAddress(getPreparedToEmail(prepared)))!
                    await recordSuppressedRecipient(prepared, row, newsletterBatchId, siteId, emailBatchId)
                    watch.skipped++
                }
                await releaseRejected(blocked.map(item => item.id))
                claimed = claimed.filter(item => !blocked.includes(item))
                if (!claimed.length) {
                    if (pending) throw new Error("Unconfirmed earlier sends in suppressed batch")
                    return
                }
            }
        } catch (error) {
            // These claims never reached the SDK.
            await releaseRejected(claimed.map(item => item.id))
            throw error
        }
        const bulk = template !== null && claimed.length > 1
        try {
            results = await submitToSes(contents, claimed, bulk ? template : null)
        } catch (error) {
            if (bulk && isBulkSendPermissionError(error)) {
                refund()
                // No bulk entry was accepted. Reserve each fallback only when
                // ready to send it, so a crash cannot strand the rest.
                await releaseRejected(claimed.map(item => item.id))
                log.warn({ newsletterBatchId }, "SES bulk permission denied, using individual sends")
                for (const { prepared } of claimed) {
                    await sendPreparedBatch(contents, [prepared], newsletterBatchId, watch, emailBatchId, null, policy)
                }
                if (pending) throw new Error("Unconfirmed earlier sends in fallback batch")
                return
            } else {
                const reason = explicitRejection(error)
                if (reason) {
                    policy.refuse(reason)
                    await recordRejections(claimed.map(item => ({ ...item, reason })), newsletterBatchId)
                } else {
                    log.error({ newsletterBatchId, count: claimed.length }, "Uncertain SES result; reservations retained")
                }
                throw error
            }
        }
        // Keep persistence outside the SES catch: MySQL failure is NOT a
        // rejection. Missing/malformed results also retain their reservations.
        const accepted: Acceptance[] = []
        const rejected: (ClaimedRecipient & { reason: string })[] = []
        const ids = results.flatMap(row => row?.MessageId ? [row.MessageId] : [])
        if (results.length !== claimed.length || new Set(ids).size !== ids.length) {
            throw new Error("Cannot correlate bulk SES response; reservations retained")
        }
        for (const [index, item] of claimed.entries()) {
            const result = classifyEntry(results[index])
            if (result.accepted) {
                const { toEmail, recipientData, formattedContents } = getPreparedRecipientData(item.prepared)
                accepted.push({
                    id: item.id, newsletterBatchId, toEmail, recipientData,
                    messageId: result.accepted, formatedContents: formattedContents,
                })
            } else if (result.rejected) {
                policy.refuse(result.rejected)
                rejected.push({ ...item, reason: result.rejected })
            }
        }
        // A failed acceptance write must not strand explicit rejections. Wait for
        // both independent writes before allowing any SQS retry.
        const writes = await Promise.allSettled([
            confirmDispatches(accepted),
            recordRejections(rejected, newsletterBatchId),
        ])
        for (const write of writes) if (write.status === "rejected") throw write.reason
        if (accepted.length !== claimed.length) {
            log.error({
                newsletterBatchId, accepted: accepted.length, rejected: rejected.length,
                uncertain: claimed.length - accepted.length - rejected.length,
            }, "Incomplete SES send")
            throw new Error("Incomplete SES send")
        }
    }
    if (pending) throw new Error("Waiting for confirmation of " + pending + " earlier sends")
}

async function submitToSes(contents: MailgunMessage, claimed: ClaimedRecipient[], template: BulkTemplate | null) {
    const client = sesNewsletterClient()
    const tags = ({ prepared, id }: ClaimedRecipient) => [
        ...(prepared.request.EmailTags || []),
        { Name: DISPATCH_TAG, Value: id },
    ]
    if (!template) {
        const { MessageId } = await client.send(new SendEmailCommand({
            ...claimed[0].prepared.request, EmailTags: tags(claimed[0]),
        }))
        return [{ Status: "SUCCESS", MessageId }]
    }
    const request = prepareBulkEmailRequest(contents, claimed.map(item => item.prepared), template)
    if (!request) throw new Error("Bulk SES request could not be prepared")
    const response = await client.send(new SendBulkEmailCommand({
        ...request,
        DefaultEmailTags: undefined,
        BulkEmailEntries: request.BulkEmailEntries!.map((entry, i) => ({
            ...entry, ReplacementTags: tags(claimed[i]),
        })),
    }))
    return response.BulkEmailEntryResults || []
}

async function recordRejections(rejections: (ClaimedRecipient & { reason: string })[], newsletterBatchId: string) {
    if (!rejections.length) return
    await releaseRejected(rejections.map(row => row.id))
    await createNewsletterErrors(rejections.map(({ id, prepared, reason }) => {
        const { toEmail, recipientData, formattedContents } = getPreparedRecipientData(prepared)
        return { messageId: id, error: reason, newsletterBatchId, toEmail, recipientData, formatedContents: formattedContents }
    }))
}
