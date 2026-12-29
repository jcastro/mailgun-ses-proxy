import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "@/app/healthcheck/route"
import { startWorker } from "@/lib/core/sqs-worker"
let validateAndSend: typeof import("@/service/newsletter-service").validateAndSend

const h = vi.hoisted(() => ({
    get: vi.fn(), ses: vi.fn(), sqs: vi.fn(), released: vi.fn(),
    error: vi.fn(), confirmed: vi.fn(), create: vi.fn(), omitted: vi.fn(),
    suppression: vi.fn(), transaction: vi.fn(), lookup: vi.fn(),
}))
vi.unmock("@/service/newsletter-service")
vi.mock("@/lib/database", () => ({ prisma: { $queryRaw: async () => [1] } }))
vi.mock("@/service/aws/awsHelper", () => ({
    sqsClient: () => ({ send: h.sqs }), sesNewsletterClient: () => ({ send: h.ses }),
    QUEUE_URL: { NEWSLETTER: "fake" },
}))
vi.mock("@aws-sdk/client-sesv2", () => ({
    SendBulkEmailCommand: class { constructor(public input: unknown) {} },
    SendEmailCommand: class { constructor(public input: unknown) {} },
}))
vi.mock("@/service/database/db", () => ({
    getNewsletterContent: h.get,
    getActiveSuppressedRecipients: h.lookup,
    getNewsletterSentRecipients: async () => new Set(),
    shouldPersistNewsletterFormattedContents: () => false,
    createNewsletterErrors: h.error, saveLocalSuppression: h.omitted,
    prisma: { $transaction: h.transaction },
    getNewsletterMessage: async () => ({ id: "past" }),
    getNewsletterMessageForSuppression: async () => ({
        toEmail: "a10@example.org", newsletterBatchId: "past", newsletterBatch: { siteId: "example" },
    }),
    saveNewsletterNotification: vi.fn(),
    upsertRecipientSuppression: h.suppression,
    createNewsletterBatchEntry: h.create,
}))
vi.mock("@/service/database/dispatch", async original => ({
    ...await original<typeof import("@/service/database/dispatch")>(),
    reserveDispatches: async (_id: string, keys: string[]) => ({ owned: keys, pending: 0 }),
    confirmDispatches: h.confirmed, releaseRejected: h.released,
}))

const msg = (Body: string) => ({
    Body, MessageId: "msg-" + Body, ReceiptHandle: "receipt-" + Body,
    MessageAttributes: {
        siteId: { DataType: "String", StringValue: "example" },
        from: { DataType: "String", StringValue: "sender@example.org" },
    },
})
const batch = (n = 10, prefix = "a") => ({
    to: Array.from({ length: n }, (_, i) => prefix + i + "@example.org"),
    from: "sender@example.org", subject: "Example", text: "Test",
    "v:email-id": "0123456789abcdef01234567",
})

beforeEach(async () => {
    vi.resetModules()
    for (const mock of Object.values(h)) mock.mockReset()
    vi.stubEnv("NEWSLETTER_QUEUE", "fake")
    vi.stubEnv("NEWSLETTER_NOTIFICATION_QUEUE", "")
    vi.stubEnv("TRANSACTIONAL_NOTIFICATION_QUEUE", "")
    vi.stubEnv("RATE_LIMIT", "10")
    vi.stubEnv("MAX_CONCURRENT", "1")
    vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
    vi.stubEnv("SES_BULK_SEND_SIZE", "10")
    vi.stubEnv("LOG_LEVEL", "silent")
    validateAndSend = (await import("@/service/newsletter-service")).validateAndSend
    h.create.mockResolvedValue({ id: "batch" })
    h.lookup.mockResolvedValue(new Map())
    h.sqs.mockResolvedValue({ MessageId: "example" })
})
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

describe("Newsletter resilience", () => {
    it.each(["commit", "rollback", "other-site", "last"])("checks queued addresses during %s", async mode => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        const { handleNewsletterEmailEvent } = await import("@/service/events-service")
        const total = mode === "last" ? 11 : 12
        h.get.mockResolvedValue(batch(total))
        h.suppression.mockResolvedValue({
            active: true, reason: "unsubscribe", siteId: mode === "other-site" ? "other" : "example",
            source: "ses-subscription", email: "a10@example.org", failureCount: 0,
        })
        h.transaction.mockImplementation(async fn => {
            const result = await fn({})
            if (mode === "rollback") throw new Error("failed commit")
            return result
        })
        const recipients: string[] = []
        h.ses.mockImplementation(async ({ input }) => {
            if (!recipients.length) {
                const event = handleNewsletterEmailEvent({ MessageId: "unsubscribe", Body: JSON.stringify({
                    eventType: "Subscription", subscription: { unsubscribeAll: true },
                    mail: { messageId: "past", tags: { siteId: ["example"], batchId: ["past"] } },
                }) })
                if (mode === "rollback") await expect(event).rejects.toThrow("failed commit")
                else await event
            }
            const accept = (item: { Destination: { ToAddresses: string[] } }) => ({
                Status: "SUCCESS", MessageId: "id-" + recipients.push(item.Destination.ToAddresses[0]),
            })
            return input.BulkEmailEntries ? { BulkEmailEntryResults: input.BulkEmailEntries.map(accept) } : accept(input)
        })
        const done = validateAndSend(msg("newsletter"))
        await vi.runAllTimersAsync()
        expect(await done).toBe("delete")
        expect(h.suppression).toHaveBeenCalledTimes(1)
        expect(h.lookup).toHaveBeenCalledTimes(1)
        const blocked = mode === "commit" || mode === "last"
        expect(recipients).toEqual(batch(total).to.filter((_, i) => !blocked || i !== 10))
        expect(h.omitted).toHaveBeenCalledTimes(blocked ? 1 : 0)
        expect(h.released).toHaveBeenCalledTimes(blocked ? 1 : 0)
    })

    it("signals degraded readiness when SELECT 1 works but every batch read fails in three polls", async () => {
        for (const id of ["one", "two", "three"]) h.sqs.mockResolvedValueOnce({ Messages: [msg(id)] })
        h.sqs.mockResolvedValue({ Messages: [] })
        h.get.mockRejectedValue(new Error("synthetic read failure"))
        expect((await GET()).status).toBe(503)
        const handler = vi.fn(validateAndSend)
        await startWorker({ name: "newsletter-sender", queueUrl: "fake", handler, maxPolls: 4 })
        expect(await Promise.all(handler.mock.results.map(r => r.value))).toEqual(["retry", "retry", "retry"])
        expect(h.sqs).toHaveBeenCalledTimes(4)
        expect((await GET()).status).toBe(503)
    })

    it("drains the current receipt on shutdown but leaves the rest in SQS", async () => {
        const stop = new AbortController()
        h.sqs.mockResolvedValueOnce({ Messages: [msg("a"), msg("b")] })
        const handler = vi.fn(async () => { stop.abort() })
        await startWorker({ name: "newsletter-sender", queueUrl: "fake",
            handler, maxPolls: 2, signal: stop.signal })
        expect(handler).toHaveBeenCalledTimes(1)
        expect(h.sqs).toHaveBeenCalledTimes(2)
    })

    it("does not mistake early event waits for sender failures", async () => {
        vi.stubEnv("NEWSLETTER_QUEUE", "")
        vi.stubEnv("NEWSLETTER_NOTIFICATION_QUEUE", "fake")
        h.sqs.mockResolvedValue({ Messages: [msg("early")] })
        await startWorker({ name: "newsletter-events", queueUrl: "fake",
            handler: async () => "retry" as const, maxPolls: 4 })
        expect((await GET()).status).toBe(200)
        expect(h.sqs).toHaveBeenCalledTimes(4)
    })

    it("preserves the rate budget across two batches at RATE_LIMIT=10", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        h.get.mockResolvedValueOnce(batch(10, "a")).mockResolvedValueOnce(batch(10, "b"))
        const starts: number[] = []
        h.ses.mockImplementation(({ input }) => {
            starts.push(performance.now())
            return { BulkEmailEntryResults: input.BulkEmailEntries.map((_: unknown, i: number) =>
                ({ Status: "SUCCESS", MessageId: starts.length + "-" + i })) }
        })
        const run = async () => [await validateAndSend(msg("one")), await validateAndSend(msg("two"))]
        const done = run()
        await vi.runAllTimersAsync()
        expect(await done).toEqual(["delete", "delete"])
        expect(h.ses.mock.calls.map(([cmd]) => cmd.input.BulkEmailEntries.length)).toEqual([10, 10])
        expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1000)
    })

    it("stops after an account-wide pause, even with one task in flight", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        h.get.mockResolvedValue(batch(50))
        h.ses.mockResolvedValue({ BulkEmailEntryResults: Array.from({ length: 10 },
            () => ({ Status: "ACCOUNT_SENDING_PAUSED" })) })
        const done = validateAndSend(msg("one"))
        await vi.runAllTimersAsync()
        expect(await done).toBe("retry")
        expect(h.ses).toHaveBeenCalledTimes(1)
        expect(h.error).toHaveBeenCalledTimes(1)
        expect(h.error.mock.calls[0][0]).toHaveLength(10)
    })

    it("holds the reservation for a nonempty future status without MessageId", async () => {
        h.get.mockResolvedValue(batch(2))
        h.ses.mockResolvedValue({ BulkEmailEntryResults: [
            { Status: "NOT_A_KNOWN_SES_STATUS" }, { Status: "SUCCESS", MessageId: "ok" },
        ] })
        expect(await validateAndSend(msg("one"))).toBe("retry")
        expect(h.released).not.toHaveBeenCalled()
        expect(h.confirmed.mock.calls[0][0]).toHaveLength(1)
    })

    it.each([
        [{ Status: "SUCCESS", MessageId: "same" }, { Status: "SUCCESS", MessageId: "same" }],
        [{ Status: "MESSAGE_REJECTED" }],
        [{ Status: "SUCCESS", MessageId: "" }, { Status: "INVALID_PARAMETER", MessageId: "contradiction" }],
    ])("holds ambiguous or mismatched entries without releasing addresses", async (...results) => {
        h.get.mockResolvedValue(batch(2))
        h.ses.mockResolvedValue({ BulkEmailEntryResults: results })
        expect(await validateAndSend(msg("one"))).toBe("retry")
        expect(h.released).not.toHaveBeenCalled()
        expect(h.confirmed.mock.calls.flatMap(([rows]) => rows)).toHaveLength(0)
    })

    it("does not interpret an arbitrary 4xx as a definitive refusal", async () => {
        h.get.mockResolvedValue(batch(1))
        h.ses.mockRejectedValue(Object.assign(new Error(), { $metadata: { httpStatusCode: 409 } }))
        expect(await validateAndSend(msg("one"))).toBe("retry")
        expect(h.released).not.toHaveBeenCalled()
    })

    it("paces an individual fallback without charging the refused bulk twice", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        vi.stubEnv("RATE_LIMIT", "3")
        h.get.mockResolvedValue(batch(3))
        const times: number[] = []
        h.ses.mockRejectedValueOnce(Object.assign(new Error("SendBulkEmail"), { name: "AccessDeniedException" }))
            .mockImplementation(() => {
                times.push(performance.now())
                return { MessageId: "id-" + times.length }
            })
        const result = validateAndSend(msg("one"))
        await vi.runAllTimersAsync()
        expect(await result).toBe("delete")
        expect(times[0]).toBe(0)
        expect(times[2] - times[0]).toBeGreaterThanOrEqual(666)
    })

    it.each([1, 4])("keeps a rolling 12/s budget over 5,068 recipients with concurrency %i", async concurrency => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        vi.stubEnv("RATE_LIMIT", "12")
        vi.stubEnv("MAX_CONCURRENT", String(concurrency))
        const times: number[] = []
        const recipients = new Set<string>()
        h.ses.mockImplementation(({ input }) => {
            const bulk = input.BulkEmailEntries
            const accepted = (entry: { Destination: { ToAddresses: string[] } }) => {
                recipients.add(entry.Destination.ToAddresses[0])
                return { Status: "SUCCESS", MessageId: "id-" + times.push(performance.now()) }
            }
            return bulk ? { BulkEmailEntryResults: bulk.map(accepted) } : accepted(input)
        })
        const send = async () => {
            for (const [i, size] of [1000, 1000, 1000, 1000, 1000, 68].entries()) {
                h.get.mockResolvedValueOnce(batch(size, "group-" + i + "-"))
                expect(await validateAndSend(msg(String(i)))).toBe("delete")
            }
        }
        const done = send()
        await vi.runAllTimersAsync()
        await done
        expect(times).toHaveLength(5068)
        expect(recipients.size).toBe(5068)
        expect(h.lookup).toHaveBeenCalledTimes(6)
        expect(times.every((t, i) => i < 12 || t - times[i-12] >= 1000)).toBe(true)
        expect(times.at(-1)).toBeLessThan(430_000)
    })

    it("caps the size of a bulk request to the configured per-second budget", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        vi.stubEnv("RATE_LIMIT", "2")
        h.get.mockResolvedValue(batch(4))
        h.ses.mockImplementation(({ input }) => ({ BulkEmailEntryResults: input.BulkEmailEntries.map(
            (_: unknown, i: number) => ({ Status: "SUCCESS", MessageId: h.ses.mock.calls.length + "-" + i })) }))
        const result = validateAndSend(msg("one"))
        await vi.runAllTimersAsync()
        expect(await result).toBe("delete")
        expect(h.ses.mock.calls.map(([cmd]) => cmd.input.BulkEmailEntries.length)).toEqual([2, 2])
    })
})
