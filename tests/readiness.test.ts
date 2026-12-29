import pino from "pino"
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest"
import { loggerOptions } from "@/lib/core/logger"
import { trackWorker, workersReady } from "@/lib/core/worker-health"

const query = vi.hoisted(() => vi.fn())
vi.mock("@/lib/database", () => ({ prisma: { $queryRaw: query } }))

describe("public readiness", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.resetModules()
        query.mockReset().mockResolvedValue([{ ok: 1 }])
        for (const key of ["NEWSLETTER_QUEUE", "NEWSLETTER_NOTIFICATION_QUEUE", "TRANSACTIONAL_NOTIFICATION_QUEUE"]) {
            vi.stubEnv(key, undefined)
        }
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllEnvs()
    })

    it("does not require unconfigured workers, or expose database failures", async () => {
        const { GET } = await import("@/app/healthcheck/route")
        query.mockRejectedValueOnce(new Error("db-private-value"))
        const failure = await GET()
        expect(failure.status).toBe(503)
        expect(await failure.json()).toEqual({ status: 503, timestamp: expect.any(String) })
        expect(failure.headers.get("Cache-Control")).toBe("no-store")
        await vi.advanceTimersByTimeAsync(2100)
        expect((await GET()).status).toBe(200)
    })

    it("bounds probe latency and shares a single pending database request during an outage", async () => {
        const { GET } = await import("@/app/healthcheck/route")
        let complete!: () => void
        query.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve }))
        const responses = Promise.all(Array.from({ length: 10 }, () => GET()))
        await vi.advanceTimersByTimeAsync(2001)
        expect((await responses).every(r => r.status === 503)).toBe(true)
        await vi.advanceTimersByTimeAsync(3000)
        expect((await GET()).status).toBe(503)
        expect(query).toHaveBeenCalledTimes(1)
        complete()
        await vi.advanceTimersByTimeAsync(1)
        expect((await GET()).status).toBe(200)
        expect(query).toHaveBeenCalledTimes(2)
    })

    it("detects an absent worker across module loads and allows long newsletter processing", async () => {
        const { GET } = await import("@/app/healthcheck/route")
        vi.stubEnv("NEWSLETTER_QUEUE", "configured")
        expect((await GET()).status).toBe(503)
        const worker = trackWorker("newsletter-sender", 35, 3600)
        worker.processing()
        vi.advanceTimersByTime(3_599_000)
        expect((await GET()).status).toBe(200)
        vi.advanceTimersByTime(17_000)
        expect((await GET()).status).toBe(503)
        worker.polling()
        worker.complete(true)
        expect((await GET()).status).toBe(200)
        vi.advanceTimersByTime(51_000)
        expect((await GET()).status).toBe(503)
    })

    it("requires actual progress to clear a repeated processing failure", () => {
        vi.stubEnv("NEWSLETTER_QUEUE", "configured")
        const sender = trackWorker("newsletter-sender", 35, 3600)
        for (let i = 0; i < 3; i++) {
            sender.progress(false)
            sender.complete(true)
        }
        expect(workersReady()).toBe(false)
        sender.progress(true)
        expect(workersReady()).toBe(true)
    })

    it("tolerates a transient error, reports repeated errors and recovers after a good poll", () => {
        vi.stubEnv("NEWSLETTER_NOTIFICATION_QUEUE", "configured")
        const worker = trackWorker("newsletter-events", 35, 30)
        worker.complete(false)
        worker.complete(false)
        expect(workersReady()).toBe(true)
        worker.complete(false)
        expect(workersReady()).toBe(false)
        worker.complete(true)
        expect(workersReady()).toBe(true)
    })
})

it("keeps operational identifiers without serializing recipient or error contents", () => {
    const lines: string[] = []
    const log = pino({ ...loggerOptions, level: "info" }, { write: line => lines.push(line) })
    const error = Object.assign(new Error("detail-secret"), {
        code: "P1001", $metadata: { httpStatusCode: 503 }, sql: "raw-secret",
    })
    log.error({ email: "private@example.com", headers: { authorization: "header-secret" },
        message: "content-secret", messageId: "operational-id", queueUrl: "queue-secret", err: error }, "Failed")
    log.error(error, "Database query failed")
    expect(lines).toHaveLength(2)
    expect(lines.join("")).not.toMatch(/secret|example\.com/)
    expect(JSON.parse(lines[0])).toMatchObject({ messageId: "operational-id", err: { code: "P1001", status: 503 } })
})
