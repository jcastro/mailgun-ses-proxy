import { NextRequest } from "next/server"
import { describe, expect, it, vi } from "vitest"
import { GET as events } from "@/app/dashboard/api/events/route"
import { GET as batches } from "@/app/dashboard/api/newsletters/route"
import { GET as detail } from "@/app/dashboard/api/newsletters/[id]/route"

const { find, errors } = vi.hoisted(() => ({ find: vi.fn(async () => []), errors: vi.fn(async () => []) }))
vi.mock("@/lib/dashboard/auth", () => ({ getSessionFromCookies: async () => ({ id: "operator" }) }))
vi.mock("@/service/dashboard-metrics", () => ({ newsletterMetrics: async () => ({ totalMessages: 0, totalSuppressed: 0 }) }))
vi.mock("@/service/events-service/event-data", () => ({ eventRows: find }))
vi.mock("@/service/database/batch-metadata", () => ({
    batchMetadata: async () => new Map([["id", { id: "id", metadata: { subject: "Example" } }]]),
}))
vi.mock("@/lib/database", () => ({ prisma: {
    newsletterNotifications: { count: async () => 0, groupBy: async () => [] },
    newsletterBatch: { count: async () => 0, findMany: find },
    newsletterMessages: { findMany: find },
    newsletterErrors: { count: async () => 111, findMany: errors },
} }))

const get = (query: string) => new NextRequest("https://proxy.example.org/api?" + query)
const ctx = { params: Promise.resolve({ id: "id" }) }
describe("dashboard pagination", () => {
    it.each(["page=n/a&limit=unknown", "page=4oops&limit=8px", "page=9999999999999999&limit=1.2"])(
        "does not pass unsafe offsets or NaN to a database read: %s", async query => {
            for (const response of [await events(get(query)), await batches(get(query)), await detail(get(query), ctx)]) {
                expect(response.status).toBe(200)
                const json = await response.json()
                expect((json.messages ?? json).pagination).toMatchObject({ page: 1, limit: 20 })
            }
            expect(find.mock.calls.slice(-3)).toEqual(Array.from({ length: 3 }, () =>
                [expect.objectContaining({ skip: 0, take: 20 })]))
        })
    it("pages errors independently, with stable ties, retaining the old default and count", async () => {
        const first = await (await detail(get("page=2&limit=125"), ctx)).json()
        expect(first.messages.pagination).toMatchObject({ page: 2, limit: 100 })
        expect(first.errors).toMatchObject({ total: 111, data: [], pagination: { page: 1, limit: 50, totalPages: 3 } })
        const second = await (await detail(get("errorPage=3&errorLimit=40"), ctx)).json()
        expect(second.messages.pagination.page).toBe(1)
        expect(errors).toHaveBeenLastCalledWith(expect.objectContaining({
            skip: 80, take: 40, orderBy: [{ created: "desc" }, { id: "desc" }],
        }))
    })
})
