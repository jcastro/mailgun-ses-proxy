import { describe, it, vi, expect, beforeEach } from "vitest"
import { sendSystemMail } from "@/service/transaction-email-service"
import { getNewsletterUsage } from "@/service/stats-service"

vi.unmock("@/service/transaction-email-service")
vi.unmock("@/service/stats-service")
const h = vi.hoisted(() => ({ send: vi.fn(), write: vi.fn(), count: vi.fn() }))
vi.mock("@/service/aws/awsHelper", () => ({ sesSystemClient: () => ({ send: h.send }) }))
vi.mock("@/service/database/db", () => ({ prisma: {
    systemMails: { create: h.write, upsert: h.write }, newsletterMessages: { count: h.count },
    $transaction: (reads: Promise<number>[]) => Promise.all(reads),
} }))

const input = { from: "sender@example.org", to: ["user@example.org"], html: "private-token", subject: "private-subject" }
describe("Transactional receipts and accounting", () => {
    beforeEach(() => {
        vi.resetAllMocks()
        h.send.mockResolvedValue({ MessageId: "ses-confirmed" })
    })
    it("retries persistence only and omits transactional content", async () => {
        h.write.mockRejectedValueOnce(new Error("lost write")).mockResolvedValueOnce({ id: "local" })
        expect(await sendSystemMail(input)).toMatchObject({ messageId: "ses-confirmed", dbId: "local" })
        expect(h.send).toHaveBeenCalledTimes(1)
        expect(h.write).toHaveBeenCalledTimes(2)
        expect(h.write.mock.calls[0][0].create).toMatchObject({ status: "sent", contents: "", subject: "" })
    })
    it("never reports an accepted message as failed after database outage", async () => {
        h.write.mockRejectedValue(new Error("database down"))
        expect(await sendSystemMail(input)).toMatchObject({ messageId: "ses-confirmed" })
        expect(h.send).toHaveBeenCalledTimes(1)
    })
    it("still fails without a provider receipt", async () => {
        h.send.mockResolvedValue({})
        await expect(sendSystemMail(input)).rejects.toThrow()
        expect(h.write).not.toHaveBeenCalled()
    })
    it("keeps historical usage count while exposing local omissions separately", async () => {
        h.count.mockResolvedValueOnce(7).mockResolvedValueOnce(2)
        const { data } = await getNewsletterUsage({ from: 0, to: 1, siteId: "test" })
        expect(data).toMatchObject({ count: 7, sent: 5, suppressed: 2 })
        expect(h.count.mock.calls[1][0].where).toMatchObject({
            newsletterBatch: { siteId: "test" }, messageId: { startsWith: "proxy-suppressed-" },
        })
    })
})
