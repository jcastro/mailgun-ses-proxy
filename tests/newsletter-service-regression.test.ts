import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Acceptance } from "@/service/database/dispatch"

vi.unmock("@/service/newsletter-service")

async function loadNewsletterService() {
    vi.resetModules()

    const createNewsletterBatchEntry = vi.fn()
    const createNewsletterEntry = vi.fn()
    const createNewsletterErrorEntry = vi.fn()
    const saveLocalSuppression = vi.fn()
    const getNewsletterContent = vi.fn()
    const getNewsletterSentRecipients = vi.fn().mockImplementation(async () => new Set())
    const getActiveSuppressedRecipients = vi.fn().mockResolvedValue(new Map())
    const sqsSend = vi.fn()
    const sesSend = vi.fn()
    const claims = new Map<string, { id: string, confirmed: boolean }>()
    const confirmDispatches = vi.fn(async (rows: Acceptance[]) => {
        for (const row of rows) {
            await createNewsletterEntry(row.messageId, row.newsletterBatchId, row.toEmail)
            claims.get(row.id)!.confirmed = true
        }
    })
    vi.doMock("@/service/database/dispatch", async importOriginal => ({
        ...await importOriginal<typeof import("@/service/database/dispatch")>(),
        reserveDispatches: async (_batch: string, keys: string[]) => {
            let pending = 0
            const owned = keys.map(key => {
                if (claims.has(key)) {
                    if (!claims.get(key)!.confirmed) pending++
                    return null
                }
                claims.set(key, { id: key, confirmed: false })
                return key
            })
            return { pending, owned }
        },
        confirmDispatches,
        releaseRejected: async (ids: string[]) => ids.forEach(id => claims.delete(id)),
    }))

    vi.doMock("@/service/database/db", () => ({
        createNewsletterBatchEntry,
        createNewsletterEntry,
        createNewsletterErrorEntry,
        saveLocalSuppression,
        checkNewsletterAlreadySent: vi.fn(),
        getNewsletterSentRecipients,
        getActiveSuppressedRecipients,
        getNewsletterContent,
        shouldPersistNewsletterFormattedContents: vi.fn().mockReturnValue(false),
    }))

    vi.doMock("@/service/aws/awsHelper", () => ({
        QUEUE_URL: { NEWSLETTER: "https://sqs.example.com/newsletter" },
        sqsClient: () => ({ send: sqsSend }),
        sesNewsletterClient: () => ({ send: sesSend }),
    }))

    const service = await import("@/service/newsletter-service")
    return {
        service,
        confirmDispatches,
        createNewsletterBatchEntry,
        createNewsletterEntry,
        createNewsletterErrorEntry,
        saveLocalSuppression,
        getNewsletterContent,
        getNewsletterSentRecipients,
        getActiveSuppressedRecipients,
        sqsSend,
        sesSend,
    }
}

describe("Newsletter service regressions", () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it.each(["cc", "bcc", "h:Cc", "h:Bcc", "h:CC"])("rejects untracked %s destinations before persisting or enqueuing", async key => {
        const { service, createNewsletterBatchEntry, sqsSend } = await loadNewsletterService()
        await expect(service.addNewsletterToQueue({
            from: "test@example.com", to: "reader@example.com", subject: "Test", text: "Test",
            [key]: "copy@example.com",
        } as any, "test")).rejects.toThrow("CC/BCC")
        expect(createNewsletterBatchEntry).not.toHaveBeenCalled()
        expect(sqsSend).not.toHaveBeenCalled()
    })

    it("does not discard a valid batch after a prolonged database outage", async () => {
        const { service, getNewsletterContent, sesSend } = await loadNewsletterService()
        getNewsletterContent.mockRejectedValue(new Error("temporary database outage"))
        const decision = await service.validateAndSend({
            Body: "test-batch", Attributes: { ApproximateReceiveCount: "20" },
            MessageAttributes: { siteId: { StringValue: "test", DataType: "String" }, from: { StringValue: "test@example.com", DataType: "String" } },
        })
        expect(decision).toBe("retry")
        expect(getNewsletterContent).toHaveBeenCalledTimes(1)
        expect(sesSend).not.toHaveBeenCalled()
    })

    it("revalidates old queued payloads instead of sending untracked copies", async () => {
        const { service, getNewsletterContent, sesSend } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({
            from: "test@example.com", to: "reader@example.com", subject: "Test", text: "Test", "h:Cc": "copy@example.com",
        })
        expect(await service.validateAndSend({
            Body: "test-batch", MessageAttributes: { siteId: { StringValue: "test", DataType: "String" }, from: { StringValue: "test@example.com", DataType: "String" } },
        })).toBe("retry")
        expect(sesSend).not.toHaveBeenCalled()
    })

    it("buffers at most four 50-recipient tasks while sending a 5000-recipient campaign", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "2")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "50")
        const { service, getNewsletterContent, sesSend, createNewsletterEntry } = await loadNewsletterService()
        const to = Array.from({ length: 5000 }, (_, n) => n + "@example.com")
        let prepared = 0
        const variables = new Proxy({}, { get: () => { prepared++; return { name: "Reader" } } })
        getNewsletterContent.mockResolvedValue({
            from: "test@example.com", to, subject: "Hello %recipient.name%",
            html: "<p>%recipient.name%</p>" + "x".repeat(100_000),
            "v:email-id": "test", "recipient-variables": variables,
        })
        let batch = 0
        const releases: (() => void)[] = []
        sesSend.mockImplementation(() => {
            const id = batch++
            return new Promise(resolve => releases.push(() => resolve({
                BulkEmailEntryResults: Array.from({ length: 50 }, (_, n) => ({ Status: "SUCCESS", MessageId: "ses-" + id + "-" + n })),
            })))
        })
        let finished = false
        const result = service.validateAndSend({
            Body: "test-batch", MessageAttributes: { siteId: { StringValue: "test", DataType: "String" }, from: { StringValue: "test@example.com", DataType: "String" } },
        }).finally(() => { finished = true })
        await vi.waitFor(() => expect(sesSend).toHaveBeenCalledTimes(2))
        expect(prepared).toBeLessThanOrEqual(200)
        for (let tick = 0; tick < 200 && !finished; tick++) {
            releases.splice(0).forEach(release => release())
            await new Promise(resolve => setTimeout(resolve, 1))
        }
        expect(finished).toBe(true)
        expect(await result).toBe("delete")
        expect(sesSend).toHaveBeenCalledTimes(100)
        expect(createNewsletterEntry).toHaveBeenCalledTimes(5000)
    })

    it("makes progress around one slow send and waits for it before acknowledging SQS", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "2")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "false")
        const { service, getNewsletterContent, sesSend, createNewsletterEntry } = await loadNewsletterService()
        const to = Array.from({ length: 250 }, (_, n) => n + "@example.org")
        getNewsletterContent.mockResolvedValue({
            to, from: "sender@example.org", subject: "Test", text: "Test", "v:email-id": "slow",
        })
        let release!: () => void
        let sent = 0
        sesSend.mockImplementationOnce(() => new Promise(resolve => {
            release = () => resolve({ MessageId: "slow" })
        })).mockImplementation(async () => ({ MessageId: "fast-" + sent++ }))
        let done = false
        const work = service.validateAndSend({
            Body: "test-batch", MessageAttributes: {
                siteId: { StringValue: "test", DataType: "String" },
                from: { StringValue: "sender@example.org", DataType: "String" },
            },
        }).finally(() => { done = true })
        try {
            await vi.waitFor(() => expect(createNewsletterEntry).toHaveBeenCalledTimes(249))
            expect(done).toBe(false)
        } finally {
            release()
        }
        expect(await work).toBe("delete")
        expect(new Set(createNewsletterEntry.mock.calls.map(row => row[2]))).toEqual(new Set(to))
        expect(sesSend).toHaveBeenCalledTimes(250)
    })

    it("drains in-flight sends before returning a retry after producer failure", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "2")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "false")
        const { service, getNewsletterContent, getActiveSuppressedRecipients, sesSend, saveLocalSuppression } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({
            from: "test@example.com", to: ["reader@example.com", "blocked@example.com"],
            subject: "Test", html: "<p>Test</p>", "v:email-id": "test",
        })
        getActiveSuppressedRecipients.mockResolvedValue(new Map([["blocked@example.com", { reason: "complained" }]]))
        saveLocalSuppression.mockRejectedValue(new Error("test database outage"))
        let release!: () => void
        sesSend.mockImplementation(() => new Promise(resolve => { release = () => resolve({ MessageId: "ses-reader" }) }))
        let finished = false
        const result = service.validateAndSend({
            Body: "test-batch", MessageAttributes: { siteId: { StringValue: "test", DataType: "String" }, from: { StringValue: "test@example.com", DataType: "String" } },
        }).finally(() => { finished = true })
        await vi.waitFor(() => expect(sesSend).toHaveBeenCalledTimes(1))
        expect(saveLocalSuppression).toHaveBeenCalledTimes(1)
        expect(finished).toBe(false)
        release()
        expect(await result).toBe("retry")
    })

    it("validates Ghost/Mailgun newsletter messages before writing to the database or SQS", async () => {
        const { service, createNewsletterBatchEntry, sqsSend } = await loadNewsletterService()

        await expect(service.addNewsletterToQueue({
            from: "newsletter@example.com",
            to: "",
            subject: "Weekly",
            html: "<p>Hello</p>",
        } as any, "site-123")).rejects.toThrow("to is required")

        expect(createNewsletterBatchEntry).not.toHaveBeenCalled()
        expect(sqsSend).not.toHaveBeenCalled()
    })

    it("accepts comma-separated recipient lists from Mailgun-compatible payloads", async () => {
        const { service } = await loadNewsletterService()

        expect(() => service.validateNewsletterMessage({
            from: "newsletter@example.com",
            to: "one@example.com, two@example.com",
            subject: "Weekly",
            html: "<p>Hello</p>",
        })).not.toThrow()
    })

    it("requires either html or text content", async () => {
        const { service } = await loadNewsletterService()

        expect(() => service.validateNewsletterMessage({
            from: "newsletter@example.com",
            to: "reader@example.com",
            subject: "Weekly",
        } as any)).toThrow("html or text content is required")
    })

    it("loads sent recipients once per batch and skips already sent or duplicate recipients", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "5000")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "false")

        const {
            service,
            createNewsletterEntry,
            getNewsletterContent,
            getNewsletterSentRecipients,
            sesSend,
        } = await loadNewsletterService()

        getNewsletterContent.mockResolvedValue({
            from: "newsletter@example.com",
            to: [
                "sent@example.com",
                "new@example.com",
                "new@example.com",
                "other@example.com",
            ],
            subject: "Weekly",
            html: "<p>Hello</p>",
            "v:email-id": "ghost-email-id",
        })
        getNewsletterSentRecipients.mockResolvedValue(new Set(["sent@example.com"]))
        let messageNumber = 0
        sesSend.mockImplementation(async () => ({ MessageId: `ses-${++messageNumber}` }))

        await service.validateAndSend({
            Body: "newsletter-batch-db-id",
            ReceiptHandle: "receipt-handle",
            MessageAttributes: {
                siteId: { StringValue: "site-123", DataType: "String" },
                from: { StringValue: "newsletter@example.com", DataType: "String" },
            },
            Attributes: { ApproximateReceiveCount: "1" },
        } as any)

        expect(getNewsletterSentRecipients).toHaveBeenCalledTimes(1)
        expect(getNewsletterSentRecipients).toHaveBeenCalledWith("newsletter-batch-db-id")
        expect(sesSend).toHaveBeenCalledTimes(2)
        expect(createNewsletterEntry).toHaveBeenCalledTimes(2)
        expect(createNewsletterEntry.mock.calls.map(call => call[2]).sort()).toEqual([
            "new@example.com",
            "other@example.com",
        ])
    })

    it("skips locally suppressed recipients and records a Mailgun-compatible failed event", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "5000")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "false")

        const {
            service,
            createNewsletterEntry,
            saveLocalSuppression,
            getNewsletterContent,
            getActiveSuppressedRecipients,
            sesSend,
        } = await loadNewsletterService()

        getNewsletterContent.mockResolvedValue({
            from: "newsletter@example.com",
            to: [
                "blocked@example.com",
                "reader@example.com",
            ],
            subject: "Weekly",
            html: "<p>Hello</p>",
            "v:email-id": "ghost-email-id",
        })
        getActiveSuppressedRecipients.mockResolvedValue(new Map([
            ["blocked@example.com", {
                email: "blocked@example.com",
                reason: "complained",
                source: "ses-complaint",
                failureCount: 0,
            }],
        ]))
        sesSend.mockResolvedValue({ MessageId: "ses-reader" })

        const result = await service.validateAndSend({
            Body: "newsletter-batch-db-id",
            ReceiptHandle: "receipt-handle",
            MessageAttributes: {
                siteId: { StringValue: "site-123", DataType: "String" },
                from: { StringValue: "newsletter@example.com", DataType: "String" },
            },
            Attributes: { ApproximateReceiveCount: "1" },
        } as any)

        expect(result).toBe("delete")
        expect(sesSend).toHaveBeenCalledTimes(1)
        expect(createNewsletterEntry).toHaveBeenCalledTimes(1)
        expect(createNewsletterEntry.mock.calls[0][2]).toBe("reader@example.com")
        expect(saveLocalSuppression).toHaveBeenCalledTimes(1)
        expect(saveLocalSuppression).toHaveBeenCalledWith(
            expect.objectContaining({ type: "failed", messageId: expect.stringMatching(/^proxy-suppressed-/) }),
            expect.objectContaining({ toEmail: "blocked@example.com", newsletterBatchId: "newsletter-batch-db-id" }),
        )
    })

    it("uses SES bulk sends for compatible newsletter batches while preserving per-recipient message ids", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "5000")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "50")

        const {
            service,
            createNewsletterEntry,
            getNewsletterContent,
            sesSend,
        } = await loadNewsletterService()

        getNewsletterContent.mockResolvedValue({
            from: "newsletter@example.com",
            to: [
                "reader-1@example.com",
                "reader-2@example.com",
                "reader-3@example.com",
            ],
            subject: "Hello %recipient.name%",
            html: "<p>Hello %recipient.name%</p>",
            "h:List-Unsubscribe": "<%recipient.list_unsubscribe%>",
            "h:List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "recipient-variables": {
                "reader-1@example.com": { name: "One", list_unsubscribe: "https://example.com/u/1" },
                "reader-2@example.com": { name: "Two", list_unsubscribe: "https://example.com/u/2" },
                "reader-3@example.com": { name: "Three", list_unsubscribe: "https://example.com/u/3" },
            },
            "v:email-id": "ghost-email-id",
        })
        sesSend.mockResolvedValue({
            BulkEmailEntryResults: [
                { Status: "SUCCESS", MessageId: "ses-bulk-1" },
                { Status: "SUCCESS", MessageId: "ses-bulk-2" },
                { Status: "SUCCESS", MessageId: "ses-bulk-3" },
            ],
        })

        await service.validateAndSend({
            Body: "newsletter-batch-db-id",
            ReceiptHandle: "receipt-handle",
            MessageAttributes: {
                siteId: { StringValue: "site-123", DataType: "String" },
                from: { StringValue: "newsletter@example.com", DataType: "String" },
            },
            Attributes: { ApproximateReceiveCount: "1" },
        } as any)

        expect(sesSend).toHaveBeenCalledTimes(1)
        expect(createNewsletterEntry).toHaveBeenCalledTimes(3)
        expect(createNewsletterEntry.mock.calls.map(call => call[0])).toEqual([
            "ses-bulk-1",
            "ses-bulk-2",
            "ses-bulk-3",
        ])
    })

    it.each([
        "ses:SendBulkEmail",
        "ses:SendBulkTemplatedEmail",
    ])("falls back to individual SES sends when %s is not allowed", async (deniedAction) => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "5000")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "50")

        const {
            service,
            createNewsletterEntry,
            createNewsletterErrorEntry,
            getNewsletterContent,
            sesSend,
        } = await loadNewsletterService()

        getNewsletterContent.mockResolvedValue({
            from: "newsletter@example.com",
            to: [
                "reader-1@example.com",
                "reader-2@example.com",
            ],
            subject: "Hello",
            html: "<p>Hello</p>",
            "v:email-id": "ghost-email-id",
        })

        let callNumber = 0
        sesSend.mockImplementation(async () => {
            callNumber++
            if (callNumber === 1) {
                const error = new Error(`User is not authorized to perform \`${deniedAction}\``)
                ;(error as Error & { name: string }).name = "AccessDeniedException"
                throw error
            }

            return { MessageId: `ses-single-${callNumber - 1}` }
        })

        const result = await service.validateAndSend({
            Body: "newsletter-batch-db-id",
            ReceiptHandle: "receipt-handle",
            MessageAttributes: {
                siteId: { StringValue: "site-123", DataType: "String" },
                from: { StringValue: "newsletter@example.com", DataType: "String" },
            },
            Attributes: { ApproximateReceiveCount: "1" },
        } as any)

        expect(result).toBe("delete")
        expect(sesSend).toHaveBeenCalledTimes(3)
        expect(createNewsletterEntry).toHaveBeenCalledTimes(2)
        expect(createNewsletterEntry.mock.calls.map(call => call[0])).toEqual([
            "ses-single-1",
            "ses-single-2",
        ])
        expect(createNewsletterErrorEntry).not.toHaveBeenCalled()
    })

    it("records send failures against the internal newsletter batch id", async () => {
        vi.stubEnv("RATE_LIMIT", "1000000")
        vi.stubEnv("MAX_CONCURRENT", "5000")
        vi.stubEnv("SES_BULK_SEND_ENABLED", "false")

        const {
            service,
            createNewsletterErrorEntry,
            getNewsletterContent,
            sesSend,
        } = await loadNewsletterService()

        getNewsletterContent.mockResolvedValue({
            from: "newsletter@example.com",
            to: ["reader@example.com"],
            subject: "Hello",
            html: "<p>Hello</p>",
            "v:email-id": "ghost-email-id",
        })
        sesSend.mockRejectedValue(Object.assign(new Error("SES rejected the message"), {
            name: "MessageRejected", $metadata: { httpStatusCode: 400 },
        }))

        const result = await service.validateAndSend({
            Body: "newsletter-batch-db-id",
            ReceiptHandle: "receipt-handle",
            MessageAttributes: {
                siteId: { StringValue: "site-123", DataType: "String" },
                from: { StringValue: "newsletter@example.com", DataType: "String" },
            },
            Attributes: { ApproximateReceiveCount: "1" },
        } as any)

        expect(result).toBe("retry")
        expect(createNewsletterErrorEntry).toHaveBeenCalledTimes(1)
        expect(createNewsletterErrorEntry.mock.calls[0][2]).toBe("newsletter-batch-db-id")
        expect(createNewsletterErrorEntry.mock.calls[0][3]).toBe("reader@example.com")
    })

    const work = {
        Body: "chunk",
        MessageAttributes: {
            siteId: { StringValue: "example.com", DataType: "String" },
            from: { StringValue: "sender@example.com", DataType: "String" },
        },
    }

    const campaign = {
        from: "sender@example.com", subject: "Test", text: "Hello",
        "v:email-id": "abcdef0123456789abcdef01",
        to: Array.from({ length: 10 }, (_, n) => n + "@example.com"),
    }

    it("does not resend nine SES acceptances when the second local write fails", async () => {
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "10")
        const { service, sesSend, getNewsletterContent, createNewsletterEntry, createNewsletterErrorEntry } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue(campaign)
        createNewsletterEntry.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("lost DB"))
        sesSend.mockResolvedValue({ BulkEmailEntryResults: campaign.to.map((_, n) => ({ Status: "SUCCESS", MessageId: "ses-" + n })) })
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(sesSend).toHaveBeenCalledTimes(1)
        expect(createNewsletterErrorEntry).not.toHaveBeenCalled()
    })

    it("retries explicit rejections only, keeping missing results on hold", async () => {
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "10")
        const { service, sesSend, getNewsletterContent, createNewsletterEntry, createNewsletterErrorEntry } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({ ...campaign, to: campaign.to.slice(0, 3) })
        sesSend.mockResolvedValueOnce({ BulkEmailEntryResults: [
            { Status: "SUCCESS", MessageId: "ses-0" }, { Status: "ACCOUNT_THROTTLED" },
        ] }).mockResolvedValueOnce({ MessageId: "ses-1" })
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(createNewsletterEntry.mock.calls.map(call => call[2])).toEqual(campaign.to.slice(0, 2))
        expect(createNewsletterErrorEntry).toHaveBeenCalledTimes(1)
        expect(sesSend).toHaveBeenCalledTimes(2)
    })

    it("can retry a refusal even when saving a different acceptance failed", async () => {
        vi.stubEnv("SES_BULK_SEND_ENABLED", "true")
        vi.stubEnv("SES_BULK_SEND_SIZE", "10")
        const { service, sesSend, getNewsletterContent, createNewsletterEntry } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({ ...campaign, to: campaign.to.slice(0, 2) })
        createNewsletterEntry.mockRejectedValueOnce(new Error("lost DB"))
        sesSend.mockResolvedValueOnce({ BulkEmailEntryResults: [
            { Status: "SUCCESS", MessageId: "first" }, { Status: "ACCOUNT_THROTTLED" },
        ] }).mockResolvedValueOnce({ MessageId: "second" })
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(sesSend).toHaveBeenCalledTimes(2)
        expect(createNewsletterEntry.mock.calls.map(row => row[2])).toEqual(campaign.to.slice(0, 2))
    })

    it("holds an ambiguous single send even across a duplicate Ghost submission", async () => {
        const { service, sesSend, getNewsletterContent, createNewsletterErrorEntry } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({ ...campaign, to: campaign.to[0] })
        sesSend.mockRejectedValue(new Error("request timed out"))
        expect(await service.validateAndSend(work)).toBe("retry")
        expect(await service.validateAndSend({ ...work, Body: "new-chunk" })).toBe("retry")
        expect(sesSend).toHaveBeenCalledTimes(1)
        expect(createNewsletterErrorEntry).not.toHaveBeenCalled()
    })

    it("does not collapse previews into one permanent campaign", async () => {
        const { service, sesSend, getNewsletterContent } = await loadNewsletterService()
        getNewsletterContent.mockResolvedValue({ ...campaign, to: campaign.to[0], "o:testmode": true })
        sesSend.mockResolvedValue({ MessageId: "ses-test" })
        expect(await service.validateAndSend(work)).toBe("delete")
        expect(await service.validateAndSend({ ...work, Body: "second-preview" })).toBe("delete")
        expect(sesSend).toHaveBeenCalledTimes(2)
    })
})
