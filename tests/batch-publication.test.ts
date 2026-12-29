import { expect, it, vi } from "vitest"
import { addNewsletterToQueue } from "@/service/newsletter-service"
import { batchMetadata } from "@/service/database/batch-metadata"
import { getMailgunMessageMetadata, getEventMetadata } from "@/lib/core/mailgun-metadata"

const db = vi.hoisted(() => ({
    create: vi.fn(), update: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), send: vi.fn(),
}))
vi.unmock("@/service/newsletter-service")
vi.mock("@/lib/database", () => ({ prisma: { newsletterBatch: db } }))
vi.mock("@/service/aws/awsHelper", () => ({
    sqsClient: () => ({ send: db.send }), QUEUE_URL: { NEWSLETTER: "fake" },
}))

const input = {
    from: "from@example.org", to: ["a@example.org", "b@example.org"], "v:email-id": "0123456789abcdef01234567",
    html: "x".repeat(262144), subject: "Example", "o:testmode": false, "o:tag": ["news", "demo"],
    "recipient-variables": { "a@example.org": { name: "private-name" } },
}

it("reuses a persisted chunk after a queue failure without resending a confirmed enqueue", async () => {
    const duplicate = Object.assign(new Error("duplicate"), { code: "P2002" })
    db.create.mockResolvedValueOnce({ id: "batch" }).mockRejectedValue(duplicate)
    db.findUnique.mockResolvedValueOnce({ id: "batch", queueMessageId: null })
        .mockResolvedValueOnce({ id: "batch", queueMessageId: "receipt" })
    db.send.mockRejectedValueOnce(new Error("queue down")).mockResolvedValue({ MessageId: "receipt" })
    await expect(addNewsletterToQueue(input, "site")).rejects.toThrow("queue down")
    expect(db.update).not.toHaveBeenCalled()
    await addNewsletterToQueue(input, "site")
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "batch" }, data: { queueMessageId: "receipt" } }))
    await addNewsletterToQueue(input, "site")
    expect(db.send).toHaveBeenCalledTimes(2)
    expect(db.create.mock.calls[0][0].data.requestKey).toMatch(/^[a-f0-9]{64}$/)
})

it("uses compact data only for new rows and reads legacy rows separately", async () => {
    db.create.mockResolvedValueOnce({ id: "fresh" })
    db.send.mockResolvedValueOnce({ MessageId: "fresh" })
    await addNewsletterToQueue(input, "site")
    const data = db.create.mock.calls.at(-1)![0].data
    expect(data.metadata).not.toContain("private-name")
    expect(data.metadata).not.toContain("a@example.org")
    expect(data.metadata.length).toBeLessThan(400)
    db.findMany.mockImplementation(async ({ select, where }) => {
        if (!select.contents) return [{ id: "new", metadata: data.metadata }, { id: "old", metadata: null }]
        expect(where.id.in).toEqual(["old"])
        return [{ id: "old", contents: data.contents }]
    })
    const rows = await batchMetadata(["new","old"], getMailgunMessageMetadata)
    expect(rows.get("new")?.metadata).toEqual(getMailgunMessageMetadata(input))
    expect(rows.get("old")?.metadata).toEqual(rows.get("new")?.metadata)
    expect((await batchMetadata(["new","old"], getEventMetadata)).get("new")?.metadata).toEqual(getEventMetadata(input))
})

it("does not turn a failed receipt write after SQS success into a client retry", async () => {
    db.create.mockResolvedValueOnce({ id: "b2" })
    db.update.mockRejectedValueOnce(new Error("write failed"))
    db.send.mockResolvedValueOnce({ MessageId: "receipt2" })
    expect((await addNewsletterToQueue(input, "site")).messageId).toBe("receipt2")
})
