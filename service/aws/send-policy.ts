import type { BulkEmailStatus } from "@aws-sdk/client-sesv2"

// A new SDK enum member is not automatically proof of rejection.
const refusals = new Set<string>([
    "ACCOUNT_DAILY_QUOTA_EXCEEDED", "ACCOUNT_SENDING_PAUSED", "ACCOUNT_SUSPENDED",
    "ACCOUNT_THROTTLED", "CONFIGURATION_SET_NOT_FOUND", "CONFIGURATION_SET_SENDING_PAUSED",
    "FAILED", "INVALID_PARAMETER", "INVALID_SENDING_POOL_NAME", "MAIL_FROM_DOMAIN_NOT_VERIFIED",
    "MESSAGE_REJECTED", "TEMPLATE_NOT_FOUND", "TRANSIENT_FAILURE",
] satisfies BulkEmailStatus[])
const explicitErrors = new Set([
    "AccountSuspendedException", "BadRequestException", "LimitExceededException", "MailFromDomainNotVerifiedException",
    "MessageRejected", "MessageRejectedException", "NotFoundException", "SendingPausedException",
    "TooManyRequestsException", "AccessDeniedException",
])
const paused = new Set([
    "ACCOUNT_SENDING_PAUSED", "ACCOUNT_SUSPENDED", "ACCOUNT_DAILY_QUOTA_EXCEEDED",
    "CONFIGURATION_SET_NOT_FOUND", "CONFIGURATION_SET_SENDING_PAUSED", "INVALID_SENDING_POOL_NAME",
    "AccountSuspendedException", "SendingPausedException",
])
const abortBatch = new Set([
    "TEMPLATE_NOT_FOUND", "MAIL_FROM_DOMAIN_NOT_VERIFIED", "MailFromDomainNotVerifiedException",
    "AccessDeniedException", "NotFoundException",
])

export function explicitRejection(error: unknown) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
    return error instanceof Error && status !== undefined && status >= 400 && status < 500 && status !== 408
        && explicitErrors.has(error.name) ? error.name : undefined
}

export type Entry = { Status?: string, MessageId?: string, Error?: string }

export function classifyEntry(entry: Entry | undefined) {
    if (entry?.Status === "SUCCESS" && typeof entry.MessageId === "string" && entry.MessageId.trim()
        && !entry.Error) return { accepted: entry.MessageId }
    if (entry?.Status && refusals.has(entry.Status) && entry.MessageId === undefined) {
        return { rejected: entry.Status }
    }
    return {}
}

// The process uses one SES newsletter client, region and configuration set.
// Keep the clock across Ghost chunks, without retaining recipients or payloads.
let nextStart = 0
let pausedUntil = 0

export class SendPolicy {
    private stopped = false

    constructor(private rate: number, private cancelQueued: () => void, private signal?: AbortSignal) {}

    check() {
        this.signal?.throwIfAborted()
        if (this.stopped || performance.now() < pausedUntil) throw new Error("SES sending temporarily paused")
    }

    refuse(reason: string) {
        if (paused.has(reason)) pausedUntil = performance.now() + 30_000 + Math.random() * 15_000
        else if (!abortBatch.has(reason)) return
        this.stopped = true
        this.cancelQueued()
    }

    async acquire(count: number) {
        for (;;) {
            this.check()
            const now = performance.now()
            const wait = nextStart - now
            if (wait >= 1) {
                await new Promise(resolve => { setTimeout(resolve, Math.ceil(wait)) })
                continue
            }
            const until = now + count * 1000 / this.rate
            nextStart = until
            // Only a definitive denial of the entire bulk operation can refund its slot.
            return () => { if (nextStart === until) nextStart = 0 }
        }
    }
}
