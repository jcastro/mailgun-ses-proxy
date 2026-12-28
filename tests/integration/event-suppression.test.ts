import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const testUrl = process.env.TEST_DATABASE_URL

describe.skipIf(!testUrl)("event and suppression transactions (real MySQL)", () => {
    let prisma: typeof import("@/lib/database").prisma
    let handle: typeof import("@/service/events-service").handleNewsletterEmailEvent
    const siteId = `test-${randomUUID()}`
    const messageId = randomUUID()
    const email = "reader@example.com"
    let batchId: string

    beforeAll(async () => {
        if (!testUrl || !new URL(testUrl).pathname.endsWith("_test")) throw new Error("A dedicated *_test database is required")
        vi.stubEnv("DATABASE_URL", testUrl)
        vi.resetModules()
        ;({ prisma } = await import("@/lib/database"))
        ;({ handleNewsletterEmailEvent: handle } = await import("@/service/events-service"))
        const batch = await prisma.newsletterBatch.create({ data: { siteId, batchId: "ghost-1", fromEmail: "test@example.com", contents: "{}" } })
        batchId = batch.id
        await prisma.newsletterMessages.create({ data: { messageId, newsletterBatchId: batchId, toEmail: email, formatedContents: "" } })
    })

    afterAll(async () => {
        if (!prisma) return
        if (!batchId) return
        await prisma.newsletterNotifications.deleteMany({ where: { newsletter: { newsletterBatchId: batchId } } })
        await prisma.suppressedRecipient.deleteMany({ where: { siteId } })
        await prisma.newsletterMessages.deleteMany({ where: { newsletterBatchId: batchId } })
        await prisma.newsletterDispatch.deleteMany({ where: { newsletterBatchId: batchId } })
        await prisma.newsletterBatch.delete({ where: { id: batchId } })
        await prisma.$disconnect()
        vi.unstubAllEnvs()
    })

    beforeEach(async () => {
        // Ghost polls the whole site, including synthetic IDs from the local omission test.
        await prisma.newsletterNotifications.deleteMany({ where: { newsletter: { newsletterBatchId: batchId } } })
        await prisma.suppressedRecipient.deleteMany({ where: { siteId } })
    })

    function notification(id: string, type: "Bounce" | "Complaint" | "DeliveryDelay" | "Delivery" = "Bounce") {
        return {
            MessageId: randomUUID(),
            Attributes: { ApproximateReceiveCount: "10" },
            Body: JSON.stringify({ Type: "Notification", MessageId: id, Message: JSON.stringify({
                eventType: type,
                mail: { messageId, timestamp: new Date().toISOString(), tags: { siteId: [siteId], batchId: ["ghost-1"] } },
                bounce: type === "Bounce" ? { bounceType: "Transient", bouncedRecipients: [{ emailAddress: email }] } : undefined,
                complaint: type === "Complaint" ? { complaintFeedbackType: "abuse" } : undefined,
                deliveryDelay: type === "DeliveryDelay" ? { delayType: "MailboxFull" } : undefined,
            }) }),
        }
    }

    it("commits a local omission and event together, once per id", async () => {
        const { saveLocalSuppression } = await import("@/service/database/db")
        const skip = {
            notificationId: randomUUID(), messageId: "proxy-suppressed-" + randomUUID(),
            type: "failed", raw: "{}", timestamp: new Date(),
        }
        const data = { newsletterBatchId: batchId, toEmail: email, recipientData: "{}", formatedContents: "" }
        await saveLocalSuppression(skip, data)
        await saveLocalSuppression(skip, data)
        expect(await prisma.newsletterNotifications.count({ where: { messageId: skip.messageId } })).toBe(1)
        const other = "proxy-suppressed-" + randomUUID()
        await expect(saveLocalSuppression({ ...skip, messageId: other }, data)).rejects.toThrow()
        expect(await prisma.newsletterMessages.count({ where: { messageId: other } })).toBe(0)
    })

    it("counts one bounce once despite two SQS deliveries", async () => {
        await handle(notification("transient-1"))
        await handle(notification("transient-1"))
        const row = await prisma.suppressedRecipient.findUniqueOrThrow({ where: { siteId_email: { siteId, email } } })
        expect(row.failureCount).toBe(1)
        expect(row.active).toBe(false)
        expect(await prisma.newsletterNotifications.count({ where: { messageId } })).toBe(1)
    })

    it("commits just one suppression if the same bounce arrives concurrently", async () => {
        await Promise.all(Array.from({ length: 4 }, () => handle(notification("concurrent"))))
        const row = await prisma.suppressedRecipient.findUniqueOrThrow({ where: { siteId_email: { siteId, email } } })
        expect(row.failureCount).toBe(1)
        expect(row.active).toBe(false)
        expect(await prisma.newsletterNotifications.count({ where: { messageId } })).toBe(1)
    })

    it("deduplicates opens by SNS identity but never hides a conflicting event", async () => {
        const opened = (id: string) => ({
            MessageId: randomUUID(),
            Body: JSON.stringify({ Type: "Notification", MessageId: id, Message: JSON.stringify({
                eventType: "Open", mail: { messageId, tags: { siteId: [siteId], batchId: ["ghost-1"] } },
            }) }),
        })
        await Promise.all([handle(opened("a")), handle(opened("b")), handle(opened("a"))])
        expect(await prisma.newsletterNotifications.count({ where: { messageId, type: "opened" } })).toBe(2)
        await expect(handle(notification("a", "Complaint"))).rejects.toMatchObject({ code: "P2002" })
        expect(await prisma.suppressedRecipient.count({ where: { siteId } })).toBe(0)
    })

    it("reserves once under contention and repairs a lost send response from the matching event", async () => {
        const { deliveryKey, reserveDispatches, confirmDispatches, releaseRejected } = await import("@/service/database/dispatch")
        const key = deliveryKey(siteId, "ghost-1", batchId, email)
        const attempts = await Promise.all([reserveDispatches(batchId, [key]), reserveDispatches(batchId, [key])])
        const owned = attempts.flatMap(a => a.owned).filter(Boolean)
        expect(owned).toHaveLength(1)
        expect(attempts.map(a => a.pending).sort()).toEqual([0, 1])
        const id = owned[0]!
        const recoveredMessageId = randomUUID()
        const event = (recipient: string) => ({
            MessageId: randomUUID(), Attributes: { ApproximateReceiveCount: "1" },
            Body: JSON.stringify({
                eventType: "Send", mail: {
                    messageId: recoveredMessageId, timestamp: new Date().toISOString(), destination: [recipient],
                    tags: { siteId: [siteId], batchId: ["ghost-1"], proxyDispatch: [id] },
                },
            }),
        })
        expect(await handle(event("wrong@example.com"))).toBe("retry")
        expect(await prisma.newsletterMessages.count({ where: { id } })).toBe(0)
        await handle(event(email))
        await confirmDispatches([{ id, newsletterBatchId: batchId, messageId: recoveredMessageId, toEmail: email, formatedContents: "" }])
        await releaseRejected([id])
        expect(await reserveDispatches(batchId, [key])).toEqual({ owned: [null], pending: 0 })
        expect(await prisma.newsletterMessages.count({ where: { messageId: recoveredMessageId } })).toBe(1)
        expect(await prisma.newsletterNotifications.count({ where: { messageId: recoveredMessageId, type: "accepted" } })).toBe(1)
    })

    it("rolls back a whole acceptance set and permits another attempt only on explicit rejection", async () => {
        const { reserveDispatches, confirmDispatches, releaseRejected } = await import("@/service/database/dispatch")
        const keys = [randomUUID(), randomUUID()]
        const { owned } = await reserveDispatches(batchId, keys)
        const ids = owned.map(id => id!)
        const rows = ids.map(id => ({ id, newsletterBatchId: batchId, messageId: randomUUID(), toEmail: email, formatedContents: "" }))
        rows[1].messageId = messageId // already exists
        await expect(confirmDispatches(rows)).rejects.toThrow()
        expect(await prisma.newsletterMessages.count({ where: { id: { in: ids } } })).toBe(0)
        expect((await reserveDispatches(batchId, keys)).pending).toBe(2)
        await releaseRejected([ids[1]])
        const retried = await reserveDispatches(batchId, keys)
        expect(retried.pending).toBe(1)
        expect(retried.owned[0]).toBeNull()
        expect(retried.owned[1]).toBeTruthy()
    })

    it("keeps delays out of Ghost and suppressions, including after SNS redelivery", async () => {
        const { getEmailEvents } = await import("@/service/events-service/events-utils")
        const { newsletterMetrics } = await import("@/service/dashboard-metrics")
        const events = (type: string) => getEmailEvents({
            siteId, type, limit: 1, start: 0, begin: 0, end: Date.now() / 1000 + 60,
            order: "asc", url: "https://proxy.example/events",
        })
        for (const id of ["delay-1", "delay-1", "delay-2", "delay-3"]) {
            await handle(notification(id, "DeliveryDelay"))
        }
        expect(await prisma.newsletterNotifications.count({ where: { messageId, type: "delayed" } })).toBe(3)
        expect(await prisma.suppressedRecipient.count({ where: { siteId } })).toBe(0)
        expect(await newsletterMetrics(batchId)).toMatchObject({ totalDelayed: 1, totalFailed: 0, totalBounced: 0 })
        expect((await events("failed")).items).toHaveLength(0)
        await handle(notification("delivery-1", "Delivery"))
        expect((await events("delayed OR delivered OR failed")).items.map(e => e.event)).toEqual(["delivered"])
        expect(await newsletterMetrics(batchId)).toMatchObject({ totalDelayed: 0, totalDelivered: 1, totalFailed: 0 })
    })

    it("does not clear complaint suppression when a delayed transient bounce arrives", async () => {
        await handle(notification("complaint-1", "Complaint"))
        await handle(notification("transient-2"))
        const row = await prisma.suppressedRecipient.findUniqueOrThrow({ where: { siteId_email: { siteId, email } } })
        expect(row.active).toBe(true)
        expect(row.source).toBe("ses-complaint")
        expect(row.failureCount).toBe(1)
    })

    it("activates suppression only after three distinct transient bounces", async () => {
        for (const id of ["bounce-1", "bounce-2", "bounce-2", "bounce-3"]) await handle(notification(id))
        const row = await prisma.suppressedRecipient.findUniqueOrThrow({ where: { siteId_email: { siteId, email } } })
        expect(row.failureCount).toBe(3)
        expect(row.active).toBe(true)
        expect(row.reason).toBe("transient-bounce-threshold")
    })

    it("rolls back the event if suppression persistence fails", async () => {
        await prisma.newsletterMessages.update({ where: { messageId }, data: { toEmail: `${"x".repeat(400)}@example.com` } })
        try {
            await expect(handle(notification("rollback-1"))).rejects.toThrow()
            expect(await prisma.newsletterNotifications.count({ where: { messageId } })).toBe(0)
        } finally {
            await prisma.newsletterMessages.update({ where: { messageId }, data: { toEmail: email } })
        }
        await handle(notification("rollback-1"))
        expect(await prisma.newsletterNotifications.count({ where: { messageId } })).toBe(1)
    })
})
