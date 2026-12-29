import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "@/app/healthcheck/route"
import { startWorker } from "@/lib/core/sqs-worker"
let validateAndSend: typeof import("@/service/newsletter-service").validateAndSend

const h = vi.hoisted(() => ({
    get: vi.fn(), ses: vi.fn(), sqs: vi.fn(), released: vi.fn(),
    error: vi.fn(), confirmed: vi.fn(), create: vi.fn(),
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
    getActiveSuppressedRecipients: async () => new Map(),
    getNewsletterSentRecipients: async () => new Set(),
    shouldPersistNewsletterFormattedContents: () => false,
    createNewsletterErrors: h.error, saveLocalSuppression: vi.fn(),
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
    h.sqs.mockResolvedValue({ MessageId: "example" })
})
afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
})

describe("Newsletter resilience", () => {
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

    it("keeps a rolling 12/s budget for six consecutive Ghost batches with bulk size 10", async () => {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
        vi.stubEnv("RATE_LIMIT", "12")
        const times: number[] = []
        h.ses.mockImplementation(({ input }) => {
            const bulk = input.BulkEmailEntries
            const accepted = () => ({ Status: "SUCCESS", MessageId: "id-" + times.push(performance.now()) })
            return bulk ? { BulkEmailEntryResults: bulk.map(accepted) } : accepted()
        })
        const send = async () => {
            for (let i = 0; i < 6; i++) {
                h.get.mockResolvedValueOnce(batch(21, "group-" + i + "-"))
                expect(await validateAndSend(msg(String(i)))).toBe("delete")
            }
        }
        const done = send()
        await vi.runAllTimersAsync()
        await done
        expect(times).toHaveLength(126)
        for (let i = 12; i < times.length; i++) expect(times[i] - times[i-12]).toBeGreaterThanOrEqual(1000)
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
