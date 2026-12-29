import { prisma } from "@/lib/database"
import type { NewsletterBatch } from "@/lib/generated"

type Summary<T> = Pick<NewsletterBatch, "id" | "siteId" | "batchId" | "fromEmail" | "created"> & {
    metadata: T
}

// Each LONGTEXT can include a full newsletter and thousands of personalised links.
// Bound the number in flight and never retain those strings in the returned map.
const READ_SIZE = 8

export async function batchMetadata<T>(
    batchIds: string[],
    project: (contents: string, fromEmail: string) => T,
    siteId?: string,
) {
    const ids = [...new Set(batchIds)]
    const result = new Map<string, Summary<T>>()
    const legacy: string[] = []
    const fields = { id: true, siteId: true, batchId: true, fromEmail: true, created: true } as const
    // New batches have a compact projection. Only fetch bodies for old writers.
    for (let i = 0; i < ids.length; i += 100) {
        const rows = await prisma.newsletterBatch.findMany({
            where: { siteId, id: { in: ids.slice(i, i + 100) } },
            select: { ...fields, metadata: true },
        })
        for (const { metadata, ...row } of rows) {
            if (!metadata) legacy.push(row.id)
            else result.set(row.id, { ...row, metadata: project(metadata, row.fromEmail) })
        }
    }
    for (let i = 0; i < legacy.length; i += READ_SIZE) {
        const rows = await prisma.newsletterBatch.findMany({
            where: { siteId, id: { in: legacy.slice(i, i + READ_SIZE) } },
            select: { ...fields, contents: true },
        })
        for (const { contents, ...row } of rows) {
            result.set(row.id, { ...row, metadata: project(contents, row.fromEmail) })
        }
    }
    return result
}
