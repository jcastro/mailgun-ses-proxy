import { createHash, randomUUID } from "node:crypto"
import type { NotificationEvent } from "@/lib/core/aws-utils"
import { normalizeEmailAddress } from "@/lib/core/email-address"
import { prisma } from "./db"

export const DISPATCH_TAG = "proxyDispatch"

// Previews and non-Ghost clients may reuse or omit an email id. Only share a
// reservation across chunks for real Ghost campaign ids.
export function deliveryKey(siteId: string, campaignId: string, batchId: string, email: string, preview = false) {
    const scope = !preview && /^[a-f0-9]{24}$/i.test(campaignId) ? ["campaign", campaignId] : ["batch", batchId]
    return createHash("sha256").update(JSON.stringify([siteId, ...scope, normalizeEmailAddress(email)])).digest("hex")
}

export async function reserveDispatches(newsletterBatchId: string, keys: string[]) {
    const rows = keys.map(deliveryKey => ({ id: randomUUID(), deliveryKey, newsletterBatchId }))
    // Competing SQS deliveries must not both acquire the same recipient. A
    // lost INSERT response leaves an uncertain reservation, never a new send.
    const { count } = await prisma.newsletterDispatch.createMany({ data: rows, skipDuplicates: true })
    if (count === rows.length) return { owned: rows.map(row => row.id), pending: 0 }

    const existing = await prisma.newsletterDispatch.findMany({
        where: { deliveryKey: { in: keys } },
        select: { id: true, deliveryKey: true, confirmed: true },
    })
    const byKey = new Map(existing.map(row => [row.deliveryKey, row]))
    let pending = 0
    const owned = rows.map(row => {
        const match = byKey.get(row.deliveryKey)
        if (match?.id === row.id) return row.id
        if (!match?.confirmed) pending++
        return null
    })
    return { owned, pending }
}

export async function releaseRejected(ids: string[]) {
    if (ids.length) await prisma.newsletterDispatch.deleteMany({ where: { id: { in: ids }, confirmed: false } })
}

export interface Acceptance {
    id: string
    messageId: string
    newsletterBatchId: string
    toEmail: string
    recipientData?: string
    formatedContents: string
}

// A Send notification can arrive before the send response. Both paths use the
// same id and transaction. Retry only the local write, never the SES call.
export async function confirmDispatches(records: Acceptance[]) {
    if (!records.length) return
    const ids = records.map(row => row.id)
    for (let attempt = 0; ; attempt++) {
        try {
            await prisma.$transaction(async tx => {
                const rows = await tx.newsletterDispatch.findMany({
                    where: { id: { in: ids } }, select: { id: true, confirmed: true },
                })
                if (rows.length !== ids.length) throw new Error("Missing newsletter reservation")
                const confirmed = new Set(rows.filter(row => row.confirmed).map(row => row.id))
                const fresh = records.filter(record => !confirmed.has(record.id))
                if (fresh.length) {
                    await tx.newsletterMessages.createMany({ data: fresh })
                    await tx.newsletterDispatch.updateMany({
                        where: { id: { in: fresh.map(row => row.id) } }, data: { confirmed: true },
                    })
                }
                if (confirmed.size) {
                    const persisted = await tx.newsletterMessages.findMany({
                        where: { id: { in: [...confirmed] } }, select: { id: true, messageId: true },
                    })
                    const saved = new Map(persisted.map(row => [row.id, row.messageId]))
                    if (records.some(row => confirmed.has(row.id) && saved.get(row.id) !== row.messageId)) {
                        throw new Error("Conflicting SES message for a confirmed reservation")
                    }
                }
            })
            return
        } catch (error) {
            if (attempt === 2) throw error
            await new Promise(resolve => { setTimeout(resolve, 50 * (attempt + 1)) })
        }
    }
}

export async function recoverDispatch(event: NotificationEvent) {
    const id = event.tags[DISPATCH_TAG]?.[0]
    const destination = event.destination
    if (!id || !destination || !event.messageId) return false
    const claim = await prisma.newsletterDispatch.findUnique({
        where: { id },
        select: {
            deliveryKey: true, newsletterBatchId: true,
            newsletterBatch: { select: { siteId: true, batchId: true } },
        },
    })
    if (!claim) return false
    const { siteId, batchId } = claim.newsletterBatch
    if (siteId !== event.tags.siteId?.[0] || batchId !== event.tags.batchId?.[0]) return false
    const matches = [false, true].some(preview =>
        deliveryKey(siteId, batchId, claim.newsletterBatchId, destination, preview) === claim.deliveryKey
    )
    if (!matches) return false
    await confirmDispatches([{
        id, messageId: event.messageId, newsletterBatchId: claim.newsletterBatchId,
        toEmail: destination, formatedContents: "",
    }])
    return true
}
