import { MailgunMessage } from "@/types/mailgun"
import { createHash } from "node:crypto"
import { compactMetadata } from "@/lib/core/mailgun-metadata"
import { NotificationEvent } from "../../lib/core/aws-utils"
import { safeStringify } from "../../lib/core/common"
import { normalizeEmailAddress, uniqueNormalizedEmails } from "../../lib/core/email-address"
import { prisma } from "../../lib/database"
import { Prisma } from "../../lib/generated"
export { prisma }

function getEnvBoolean(name: string, fallback = false) {
    const raw = process.env[name]
    if (!raw) return fallback
    return ["1", "true", "yes", "on"].includes(raw.toLowerCase())
}

const PERSIST_NEWSLETTER_FORMATTED_CONTENTS = getEnvBoolean("PERSIST_NEWSLETTER_FORMATTED_CONTENTS", false)

export async function createNewsletterBatchEntry(siteId: string, message: MailgunMessage) {
    const batchId = message["v:email-id"] || "no-batch-id-provided"
    const contents = safeStringify(message)
    const fromEmail = message.from
    const preview = ["true", "1", "yes", "on"].includes(String(message["o:testmode"]).toLowerCase())
    // Deduplicate exact retransmissions only. A campaign normally has multiple chunks.
    const requestKey = !preview && /^[a-f0-9]{24}$/i.test(batchId)
        ? createHash("sha256").update(JSON.stringify([siteId, batchId])).update(contents).digest("hex")
        : null
    const select = { id: true, queueMessageId: true }
    try {
        return await prisma.newsletterBatch.create({
            select,
            data: { siteId, batchId, contents, fromEmail, requestKey, metadata: compactMetadata({ ...message }) },
        })
    } catch (error) {
        if (!requestKey || (error as { code?: string })?.code !== "P2002") throw error
        const existing = await prisma.newsletterBatch.findUnique({ where: { requestKey, siteId, batchId }, select })
        if (!existing) throw error
        return existing
    }
}

export function markBatchQueued(id: string, queueMessageId: string) {
    return prisma.newsletterBatch.update({ where: { id }, data: { queueMessageId }, select: { id: true } })
}

export async function createNewsletterEntry(
    messageId: string,
    batchId: string,
    toEmail: string,
    recipientData: string,
    formatedContents = ""
) {
    return prisma.newsletterMessages.create({
        data: {
            newsletterBatchId: batchId,
            formatedContents,
            recipientData,
            toEmail,
            messageId,
        },
    })
}

// A retry must never see a local skip without its corresponding Ghost event.
export function saveLocalSuppression(
    event: Pick<NotificationEvent, "notificationId" | "type" | "messageId" | "timestamp" | "raw">,
    message: { newsletterBatchId: string, toEmail: string, recipientData: string, formatedContents: string },
) {
    return prisma.newsletterMessages.upsert({
        where: { messageId: event.messageId },
        update: {},
        create: {
            ...message,
            messageId: event.messageId,
            notificationEvents: { create: {
                notificationId: event.notificationId,
                type: event.type,
                timestamp: event.timestamp,
                rawEvent: event.raw,
            } },
        },
        select: { id: true },
    })
}

export function createNewsletterErrors(data: Prisma.NewsletterErrorsCreateManyInput[]) {
    return prisma.newsletterErrors.createMany({ data })
}

export function shouldPersistNewsletterFormattedContents() {
    return PERSIST_NEWSLETTER_FORMATTED_CONTENTS
}

export function saveNewsletterNotification(event: NotificationEvent, db: Prisma.TransactionClient = prisma) {
    const data = {
        messageId: event.messageId,
        rawEvent: event.raw,
        type: event.type,
        notificationId: event.notificationId,
        timestamp: event.timestamp,
    }
    return db.newsletterNotifications.create({ data, select: { id: true } })
}

export async function checkNewsletterAlreadySent(batchId: string, toEmail: string) {
    const existing = await prisma.newsletterMessages.findFirst({
        where: {
            newsletterBatchId: batchId,
            toEmail,
        },
        select: { id: true },
    })
    return !!existing
}

export async function getNewsletterSentRecipients(batchId: string) {
    const rows = await prisma.newsletterMessages.findMany({
        where: { newsletterBatchId: batchId },
        select: { toEmail: true },
    })
    return new Set(rows.map(row => normalizeEmailAddress(row.toEmail)))
}

export async function getActiveSuppressedRecipients(siteId: string, emails: string[]) {
    const normalizedEmails = uniqueNormalizedEmails(emails)
    const result = new Map<string, {
        email: string
        reason: string
        source: string
        failureCount: number
    }>()

    for (let index = 0; index < normalizedEmails.length; index += 1000) {
        const chunk = normalizedEmails.slice(index, index + 1000)
        if (!chunk.length) continue

        const rows = await prisma.suppressedRecipient.findMany({
            where: {
                siteId,
                active: true,
                email: { in: chunk },
            },
            select: {
                email: true,
                reason: true,
                source: true,
                failureCount: true,
            },
        })

        for (const row of rows) {
            result.set(normalizeEmailAddress(row.email), row)
        }
    }

    return result
}

export async function upsertRecipientSuppression({
    siteId,
    email,
    reason,
    source,
    active,
    incrementFailureCount = false,
    activateAtFailureCount,
    lastEventType,
    lastMessageId,
    lastNewsletterBatchId,
    metadata,
}: {
    siteId: string
    email: string
    reason: string
    source: string
    active: boolean
    incrementFailureCount?: boolean
    activateAtFailureCount?: number
    lastEventType?: string
    lastMessageId?: string
    lastNewsletterBatchId?: string
    metadata?: unknown
}, db: Prisma.TransactionClient = prisma) {
    const normalizedEmail = normalizeEmailAddress(email)
    const failureCount = incrementFailureCount ? 1 : 0
    const shouldActivate = active || (activateAtFailureCount !== undefined && failureCount >= activateAtFailureCount)
    const data = {
        lastEventType,
        lastMessageId,
        lastNewsletterBatchId,
        metadata: metadata === undefined ? undefined : safeStringify(metadata),
    }

    const where = { siteId_email: { siteId, email: normalizedEmail } }
    const result = await db.suppressedRecipient.upsert({
        where,
        create: {
            siteId,
            email: normalizedEmail,
            reason: shouldActivate && incrementFailureCount ? "transient-bounce-threshold" : reason,
            source,
            active: shouldActivate,
            failureCount,
            ...data,
        },
        update: {
            ...data,
            ...(incrementFailureCount ? { failureCount: { increment: 1 } } : {}),
            ...(active ? { active: true, reason, source } : {}),
        },
    })
    if (!active && !result.active) {
        const reachedThreshold = activateAtFailureCount !== undefined && result.failureCount >= activateAtFailureCount
        await db.suppressedRecipient.updateMany({
            where: { siteId, email: normalizedEmail, active: false },
            data: {
                reason: reachedThreshold ? "transient-bounce-threshold" : reason,
                source,
                ...(reachedThreshold ? { active: true } : {}),
            },
        })
        return (await db.suppressedRecipient.findUnique({ where }))!
    }
    return result
}

export async function getNewsletterContent(newsletterBatchId: string, siteId: string) {
    const result = await prisma.newsletterBatch.findUnique({
        where: { id: newsletterBatchId, siteId },
        select: { contents: true }
    })
    return result && result.contents ? JSON.parse(result.contents) : null
}

export async function saveSystemEmailEvent(event: NotificationEvent) {
    const data = {
        messageId: event.messageId,
        rawEvent: event.raw,
        type: event.type,
        notificationId: event.notificationId,
        timestamp: event.timestamp,
    }
    return prisma.systemMailNotifications.upsert({
        select: { id: true },
        where: { notificationId: event.notificationId },
        create: data,
        update: data,
    })
}

export async function getNewsletterMessage(messageId: string) {
    return prisma.newsletterMessages.findUnique({
        where: { messageId },
        select: { id: true },
    })
}

export async function getNewsletterMessageForSuppression(messageId: string, db: Prisma.TransactionClient = prisma) {
    return db.newsletterMessages.findUnique({
        where: { messageId },
        select: {
            newsletterBatchId: true, toEmail: true,
            newsletterBatch: { select: { siteId: true } },
        },
    })
}

export async function getSystemMessage(messageId: string) {
    return prisma.systemMails.findUnique({
        where: { messageId }, select: { id: true },
    })
}
