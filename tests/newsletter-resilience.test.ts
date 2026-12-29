import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET } from "@/app/healthcheck/route"
import { startWorker } from "@/lib/core/sqs-worker"
import { validateAndSend } from "@/service/newsletter-service"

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
    createNewsletterErrorEntry: h.error, saveLocalSuppression: vi.fn(),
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

beforeEach(() => {
    for (const mock of Object.values(h)) mock.mockReset()
    vi.stubEnv("NEWSLETTER_QUEUE", "fake")
    vi.stubEnv("NEWSLETTER_NOTIFICATION_QUEUE", "")
    vi.stubEnv("TRANSACTIONAL_NOTIFICATION_QUEUE", "")
    vi.stubEnv("RATE_LIMIT", "10")
    vi.stubEnv("MAX_CONCURRENT", "1")
    vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
    vi.stubEnv("SES_BULK_SEND_SIZE", "10")
    vi.stubEnv("LOG_LEVEL", "silent")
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
})
