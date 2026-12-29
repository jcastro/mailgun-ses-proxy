import { expect, it, vi } from "vitest"
import { fetchAnalyticsEvents, validateQueryParams } from "@/service/events-service/events-utils"

const h = vi.hoisted(() => ({ rows: vi.fn() }))
vi.mock("@/service/events-service/event-data", () => ({ eventRows: h.rows }))

it("filters actual batch tags before page limits, offsets and cursor selection", async () => {
    const data = Array.from({ length: 95 }, (_, n) => ({
        id: "n" + n, type: "opened", messageId: "m" + n, timestamp: new Date(5000 + n), rawEvent: "{}",
        newsletter: { toEmail: "a" + n + "@example.org", newsletterBatch: { id: "b" + n, batchId: "b",
            metadata: { subject: "spam", tags: [n % 23 ? "antispam" : "spam", "blog"], testMode: false },
        } },
    }))
    h.rows.mockImplementation(async ({ skip, take, where }) => {
        expect(where.newsletter.newsletterBatch.siteId).toBe("site-a")
        return data.filter(r => !where.OR || r.timestamp > where.OR[0].timestamp.gt).slice(skip, skip + take)
    })
    const url = new URL("https://example.org/events?tags=spam%20AND%20blog&page=1&ascending=yes&limit=2")
    const first = await fetchAnalyticsEvents(validateQueryParams(url.searchParams), "site-a", url.href)
    expect(first.items.map(i => i.id)).toEqual(["n23-m23", "n46-m46"])
    const next = new URL(first.paging.next)
    const second = await fetchAnalyticsEvents(validateQueryParams(next.searchParams), "site-a", next.href)
    expect(second.items.map(i => i.id)).toEqual(["n69-m69", "n92-m92"])
    url.searchParams.set("tags", "absent")
    expect((await fetchAnalyticsEvents(validateQueryParams(url.searchParams), "site-a", url.href)).items).toEqual([])
})

it("keeps a stable position on page two when an in-range row arrives before the offset", async () => {
    const ids = [8, 6, 4, 2]
    h.rows.mockImplementation(async ({ skip, take, orderBy, where }) => {
        expect(orderBy[0].timestamp).toBe("desc")
        return ids.filter(id => id * 1000 > where.timestamp.gt && id * 1000 < where.timestamp.lt)
            .filter(id => !where.OR || id * 1000 < where.OR[0].timestamp.lt)
            .slice(skip, skip + take).map(id => ({
                id: String(id), messageId: String(id), type: "delivered",
                created: new Date(id * 1000), timestamp: new Date(id * 1000),
                rawEvent: JSON.stringify({ eventType: "Delivery" }),
                newsletter: { toEmail: "a" + id + "@example.org",
                    newsletterBatch: { id: "batch", batchId: "campaign", fromEmail: "s@example.org", contents: "{}" } },
            }))
    })
    const fetchPage = (url: URL) => fetchAnalyticsEvents(validateQueryParams(url.searchParams), "s", url.href)
    const page1 = await fetchPage(new URL("https://example.org/events?begin=1&end=10&limit=2"))
    ids.splice(1, 0, 7)
    const page2 = await fetchPage(new URL(page1.paging.next))
    expect(page1.items.map(row => row.recipient)).toEqual(["a8@example.org", "a6@example.org"])
    expect(page2.items.map(row => row.recipient)).toEqual(["a4@example.org", "a2@example.org"])
})


it("retains numeric offsets for legacy callers and carries a tie-breaker in the next link", async () => {
    const url = new URL("https://example.org/events?begin=1&limit=2&ascending=yes&page=4")
    const row = { id: "final-uuid", type: "opened", messageId: "ses", timestamp: new Date(7500), rawEvent: "{}",
        newsletter: { toEmail: "a@example.org", newsletterBatch: { id: "b", contents: "{}" } } }
    h.rows.mockResolvedValueOnce([row]).mockResolvedValueOnce([])
    const first = await fetchAnalyticsEvents(validateQueryParams(url.searchParams), "s", url.href)
    const next = new URL(first.paging.next)
    expect(first.pages.next.page).toBe("6")
    expect(next.searchParams.get("end")).toBeTruthy()
    await fetchAnalyticsEvents(validateQueryParams(next.searchParams), "s", next.href)
    expect(h.rows.mock.calls.at(-2)?.[0].skip).toBe(4)
    expect(h.rows.mock.calls.at(-1)?.[0]).toMatchObject({
        skip: 0, where: { OR: [
            { timestamp: { gt: row.timestamp } }, { timestamp: row.timestamp, id: { gt: row.id } },
        ] },
    })
})
