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
const starts: { at: number, count: number }[] = []
let used = 0

// For example, at 12/s with a cap of 10, use 6+6 rather than 10+10
// (a burst) or only 10 per second (wasted capacity).
export function bulkSize(rate: number, cap: number) {
    const budget = Math.max(1, Math.floor(rate))
    return Math.max(1, Math.floor(budget / Math.ceil(budget / cap)))
}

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
            while (starts.length && starts[0].at + 1000 <= now) used -= starts.shift()!.count
            const full = starts.length > 0 && used + count > Math.max(1, Math.floor(this.rate))
            const wait = Math.max(nextStart, full ? starts[0].at + 1000 : 0) - now
            if (full || wait >= 1) {
                await new Promise(resolve => { setTimeout(resolve, Math.max(1, Math.ceil(wait))) })
                continue
            }
            const at = Math.ceil(now)
            let slot = starts.at(-1)
            if (!slot || slot.at !== at) {
                slot = { at, count: 0 }
                starts.push(slot)
            }
            slot.count += count
            used += count
            const until = now + count * 1000 / this.rate
            nextStart = until
            // Only a definitive denial of the entire bulk operation can refund its slot.
            return () => {
                if (starts.includes(slot)) {
                    used -= count
                    slot.count -= count
                }
                if (nextStart === until) nextStart = 0
            }
        }
    }
}
