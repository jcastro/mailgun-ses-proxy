import { prisma } from "@/lib/database"
import type { NewsletterBatch } from "@/lib/generated"

type Summary<T> = Pick<NewsletterBatch, "id" | "siteId" | "batchId" | "fromEmail"> & {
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
    for (let i = 0; i < ids.length; i += READ_SIZE) {
        const rows = await prisma.newsletterBatch.findMany({
            where: { siteId, id: { in: ids.slice(i, i + READ_SIZE) } },
            select: { id: true, siteId: true, batchId: true, contents: true, fromEmail: true },
        })
        for (const { contents, ...row } of rows) {
            result.set(row.id, { ...row, metadata: project(contents, row.fromEmail) })
        }
    }
    return result
}
