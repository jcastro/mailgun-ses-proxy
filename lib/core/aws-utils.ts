import { MailgunEvents, MailgunRecipientVariables } from "@/types/default"
import { InputError } from "@/lib/input-error"
import { normalizeEmailAddress, splitAddresses } from "./email-address"
import { BulkEmailEntry, MessageHeader, SendBulkEmailRequest, SendEmailRequest } from "@aws-sdk/client-sesv2"
import type { NewsletterNotifications, NewsletterBatch } from "../generated"
import {
    DEFAULT_MAILGUN_TAGS,
    getMailgunTags,
    getEventMetadata,
    parseStoredMailgunMessage,
    type StoredMailgunMessage,
} from "./mailgun-metadata"

export { getMailgunTags, parseStoredMailgunMessage }
export type { StoredMailgunMessage }

type RecipientVariables = Partial<MailgunRecipientVariables[string]>
type HeaderTemplate = { name: string, value: unknown }
export type BulkTemplate = { subject: string, text?: string, html?: string, keys: string[] }

const DEFAULT_NEWSLETTER_EVENT_TAGS = [
    { Name: "ghost-email", Value: "true" },
]

const HEADER_KEYS_TO_SKIP = new Set([
    "reply-to",
    "cc",
    "bcc",
    "from",
    "to",
    "subject",
    "sender",
    // SES sets these headers for Simple/Templated content and bulk requests.
    "content-disposition",
    "content-type",
    "date",
    "message-id",
    "mime-version",
    "return-path",
])

const RFC_5322_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/
const SAFE_SES_TEMPLATE_KEY = /^[A-Za-z0-9_]+$/
const MAILGUN_RECIPIENT_TOKEN = /%recipient\.([^%]+)%/g
const SES_TEMPLATE_MARKERS = /{{|}}/

function doSubstitution(inputText: string | undefined, substitutions: RecipientVariables = {}) {
    if (!inputText) return ""
    // Replace only original tokens. Recipient values (including $& and other
    // placeholder-looking text) are literal data, never replacement patterns.
    if (!inputText.includes("%recipient.")) return inputText
    return inputText.replace(MAILGUN_RECIPIENT_TOKEN, (token, key: string) =>
        Object.hasOwn(substitutions, key)
            ? String(substitutions[key as keyof RecipientVariables] ?? "")
            : token)
}

function parseRecipientVariables(value: unknown): MailgunRecipientVariables {
    if (value === undefined) return {}
    const invalid = () => new InputError("Invalid recipient-variables map")
    if (typeof value === "string") {
        try { value = JSON.parse(value) } catch { throw invalid() }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid()
    const normalized: MailgunRecipientVariables = Object.create(null)
    for (const [email, variables] of Object.entries(value)) {
        const key = normalizeEmailAddress(email)
        if (!key || !variables || typeof variables !== "object" || Array.isArray(variables)) throw invalid()
        if (Object.hasOwn(normalized, key)) throw new InputError("Ambiguous recipient-variables map")
        normalized[key] = variables
    }
    return normalized
}

function asAddressList(value: unknown): string[] | undefined {
    const addresses = splitAddresses(value)

    return addresses.length ? addresses : undefined
}

function cleanMailgunHeaderValue(value: string) {
    if (!/[,\x00-\x1F\x7F]/.test(value)) {
        const part = value.trim()
        return part === "<>" || part === "<%tag_unsubscribe_email%>" ? "" : part
    }
    return value
        .replace(/[\r\n]+[ \t]*/g, " ")
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part && part !== "<>" && part !== "<%tag_unsubscribe_email%>")
        .join(", ")
}

function getMailgunHeaderTemplates(input: any): HeaderTemplate[] {
    return Object.entries(input)
        .filter(([key]) => key.startsWith("h:"))
        .map(([key, value]) => ({ name: key.slice(2), value }))
}

function buildMailgunHeaders(
    headerTemplates: HeaderTemplate[],
    recipientVariables: RecipientVariables,
    unsubscribeTemplate?: unknown,
    unsubscribePost?: unknown
) {
    const headers = new Map<string, MessageHeader>()
    const addHeader = (name: string, value: unknown) => {
        const cleanName = name.trim()
        const key = cleanName.toLowerCase()
        if (!cleanName || HEADER_KEYS_TO_SKIP.has(key)) return
        if (!RFC_5322_HEADER_NAME.test(cleanName)) return

        const rendered = cleanMailgunHeaderValue(doSubstitution(String(value ?? ""), recipientVariables))
        if (!rendered) return
        headers.set(key, { Name: cleanName, Value: rendered })
    }

    for (const { name, value } of headerTemplates) {
        addHeader(name, value)
    }

    const unsubscribeUrl = recipientVariables.list_unsubscribe || recipientVariables.unsubscribe_url
    if (unsubscribeTemplate && !headers.has("list-unsubscribe")) {
        addHeader("List-Unsubscribe", unsubscribeTemplate)
    } else if (!unsubscribeTemplate && unsubscribeUrl && !headers.has("list-unsubscribe")) {
        addHeader("List-Unsubscribe", `<${unsubscribeUrl}>`)
    }

    if ((unsubscribeUrl || unsubscribePost) && !headers.has("list-unsubscribe-post")) {
        addHeader("List-Unsubscribe-Post", unsubscribePost || "List-Unsubscribe=One-Click")
    }

    return Array.from(headers.values())
}

function collectRecipientTemplateKeys(values: unknown[]) {
    const keys = new Set<string>()

    for (const value of values) {
        const raw = String(value ?? "")
        for (const match of raw.matchAll(MAILGUN_RECIPIENT_TOKEN)) {
            const key = match[1]
            if (!SAFE_SES_TEMPLATE_KEY.test(key)) return null
            keys.add(key)
        }
    }

    return Array.from(keys)
}

function toSESTemplate(value: unknown) {
    const raw = String(value ?? "")
    if (SES_TEMPLATE_MARKERS.test(raw)) return null

    return raw.replace(MAILGUN_RECIPIENT_TOKEN, (_, key) => `{{${key}}}`)
}

export function buildBulkTemplate(input: any): BulkTemplate | null {
    const keys = collectRecipientTemplateKeys([input.subject, input.text, input.html])
    if (!keys) return null

    const subject = toSESTemplate(input.subject)
    const text = toSESTemplate(input.text)
    const html = toSESTemplate(input.html)
    if (subject === null || text === null || html === null) return null

    return {
        subject,
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
        keys,
    }
}

function buildReplacementTemplateData(keys: string[], recipientVariables: RecipientVariables) {
    const data: Record<string, string> = {}

    for (const key of keys) {
        const value = recipientVariables[key as keyof RecipientVariables]
        data[key] = !Object.hasOwn(recipientVariables, key)
            ? `%recipient.${key}%`
            : String(value ?? "")
    }

    return JSON.stringify(data)
}

export interface PreparedEmail {
    request: SendEmailRequest
    recipientVariables: RecipientVariables
}

type PreparePayloadOptions = { deferContent?: boolean, variables?: MailgunRecipientVariables, receivers?: string[] }

export function getRecipientAddresses(input: any) {
    return asAddressList(input.to) || []
}

export function validateRecipientVariables(input: any, addresses: string[]) {
    const variables = parseRecipientVariables(input["recipient-variables"])
    const headers = getMailgunHeaderTemplates(input)
        .filter(h => /^list-unsubscribe(-post)?$/i.test(h.name))
    if (!headers.length) return variables
    for (const address of addresses) {
        const row = variables[normalizeEmailAddress(address)] || {}
        const rendered = buildMailgunHeaders(headers, row, input["h:List-Unsubscribe"], input["h:List-Unsubscribe-Post"])
        const link = rendered.find(h => h.Name?.toLowerCase() === "list-unsubscribe")?.Value
        if (!link || /%recipient\./i.test(link) || (input["h:List-Unsubscribe-Post"] && !/<https:\/\/[^<>\s]+>/i.test(link))) {
            throw new InputError("Missing or unresolved List-Unsubscribe link")
        }
    }
    return variables
}

function deferredData(value: string | undefined, variables: RecipientVariables, defer: boolean) {
    if (!defer) return { Data: doSubstitution(value, variables) }
    let rendered: string | undefined
    return { get Data() { return rendered ??= doSubstitution(value, variables) } }
}

export function* preparePayloadIterator(input: any, siteId: string, options: PreparePayloadOptions = {}): Generator<PreparedEmail> {
    const variables = options.variables ?? parseRecipientVariables(input["recipient-variables"])
    const receivers = options.receivers ?? getRecipientAddresses(input)
    const replyTo = asAddressList(input["h:Reply-To"])
    const cc = asAddressList(input["h:Cc"])
    const bcc = asAddressList(input["h:Bcc"])
    const headerTemplates = getMailgunHeaderTemplates(input)
    const unsubscribeTemplate = input["h:List-Unsubscribe"]
    const unsubscribePost = input["h:List-Unsubscribe-Post"]

    for (const receiverEmail of receivers) {
        const recipientEmail = String(receiverEmail)
        const recipientVariables = variables[normalizeEmailAddress(recipientEmail)] || {}
        const headers = buildMailgunHeaders(headerTemplates, recipientVariables, unsubscribeTemplate, unsubscribePost)
        const destination = {
            ToAddresses: [recipientEmail],
            ...(cc ? { CcAddresses: cc } : {}),
            ...(bcc ? { BccAddresses: bcc } : {}),
        }

        yield {
            request: {
            ConfigurationSetName: process.env.NEWSLETTER_CONFIGURATION_SET_NAME,
            FromEmailAddress: input.from,
            Destination: destination,
            ...(replyTo ? { ReplyToAddresses: replyTo } : {}),
            Content: {
                Simple: {
                    Subject: deferredData(input.subject, recipientVariables, options.deferContent === true),
                    Body: {
                        Text: deferredData(input.text, recipientVariables, options.deferContent === true),
                        Html: deferredData(input.html, recipientVariables, options.deferContent === true),
                    },
                    ...(headers.length ? { Headers: headers } : {}),
                },
            },
            EmailTags: [
                {
                    Name: "siteId",
                    Value: siteId,
                },
                {
                    Name: "batchId",
                    Value: input["v:email-id"],
                },
                ...DEFAULT_NEWSLETTER_EVENT_TAGS,
            ],
            },
            recipientVariables,
        }
    }
}

export function preparePayload(input: any, siteId: string): PreparedEmail[] {
    return Array.from(preparePayloadIterator(input, siteId))
}

export function canPrepareBulkPayload(input: any) {
    return buildBulkTemplate(input) !== null
}

export function prepareBulkEmailRequest(input: any, batch: PreparedEmail[], template = buildBulkTemplate(input)): SendBulkEmailRequest | null {
    if (!batch.length || !template) return null

    const firstRequest = batch[0].request
    const entries: BulkEmailEntry[] = batch.map(({ request, recipientVariables }) => {
        const headers = request.Content?.Simple?.Headers || []

        return {
            Destination: request.Destination,
            ...(headers.length ? { ReplacementHeaders: headers } : {}),
            ...(template.keys.length ? {
                ReplacementEmailContent: {
                    ReplacementTemplate: {
                        ReplacementTemplateData: buildReplacementTemplateData(template.keys, recipientVariables),
                    },
                },
            } : {}),
        }
    })

    return {
        ConfigurationSetName: firstRequest.ConfigurationSetName,
        FromEmailAddress: firstRequest.FromEmailAddress,
        ...(firstRequest.ReplyToAddresses?.length ? { ReplyToAddresses: firstRequest.ReplyToAddresses } : {}),
        ...(firstRequest.EmailTags?.length ? { DefaultEmailTags: firstRequest.EmailTags } : {}),
        DefaultContent: {
            Template: {
                TemplateContent: {
                    Subject: template.subject,
                    ...(template.text ? { Text: template.text } : {}),
                    ...(template.html ? { Html: template.html } : {}),
                },
                TemplateData: "{}",
            },
        },
        BulkEmailEntries: entries,
    }
}

const awsToMailgunType = {
    Reject: "Failed",
    Bounce: "Failed",
    // None: "Stored", <- not aws type
    Complaint: "Complained",
    Subscription: "SubscriptionChanged",
    Click: "Clicked",
    Open: "Opened",
    RenderingFailure: "Rendering-Failed",
    "Rendering Failure": "Rendering-Failed",
    DeliveryDelay: "Delayed",
    Delivery: "Delivered",
    Send: "Accepted",
}

export interface NotificationEvent {
    destination?: string
    notificationId: string
    type: string
    messageId: string
    timestamp: Date
    tags: Record<string, string[]>
    raw: any
}

export interface SuppressionDecision {
    shouldSuppress: boolean
    incrementFailureCount: boolean
    reason: string
    source: string
    metadata?: unknown
}

type SESEventPayload = {
    eventType: keyof typeof awsToMailgunType
    mail: {
        messageId: string
        timestamp?: string | Date
        tags?: Record<string, string[] | string>
        commonHeaders?: {
            from?: string[]
            to?: string[]
            subject?: string
            messageId?: string
        }
        destination?: string[]
    }
    send?: { timestamp?: string | Date }
    reject?: { timestamp?: string | Date, reason?: string }
    bounce?: {
        timestamp?: string | Date
        bounceType?: string
        bounceSubType?: string
        bouncedRecipients?: Array<{ status?: string, diagnosticCode?: string, emailAddress?: string }>
    }
    complaint?: {
        timestamp?: string | Date
        complaintFeedbackType?: string
        complainedRecipients?: Array<{ emailAddress?: string }>
    }
    delivery?: { timestamp?: string | Date, smtpResponse?: string }
    deliveryDelay?: { timestamp?: string | Date, delayType?: string, delayedRecipients?: Array<{ status?: string }> }
    open?: { timestamp?: string | Date, ipAddress?: string, userAgent?: string }
    click?: { timestamp?: string | Date, ipAddress?: string, userAgent?: string, link?: string }
    failure?: { timestamp?: string | Date, errorMessage?: string }
    subscription?: { timestamp?: string | Date, unsubscribeAll?: boolean, topicName?: string,
        newTopicPreferences?: { unsubscribeAll?: boolean } }
}

type EventEnvelope = (SESEventPayload & { Type?: undefined })
    | { Type: "Notification", Message: string, MessageId?: string }

function unwrapSnsEvent(envelope: EventEnvelope): SESEventPayload {
    return envelope.Type === "Notification" ? JSON.parse(envelope.Message) : envelope
}

export function tryUnwrapSnsEvent(inputEvent: string): SESEventPayload | null {
    try {
        return unwrapSnsEvent(JSON.parse(inputEvent))
    } catch {
        return null
    }
}

export function classifyNotificationSuppression(event: NotificationEvent): SuppressionDecision | null {
    if (event.type !== "failed" && event.type !== "complained" && event.type !== "unsubscribed") return null
    const originalSESEvent = tryUnwrapSnsEvent(event.raw)
    if (!originalSESEvent) return null

    if (originalSESEvent.eventType === "Complaint") {
        return {
            shouldSuppress: true,
            incrementFailureCount: false,
            reason: originalSESEvent.complaint?.complaintFeedbackType || "complained",
            source: "ses-complaint",
            metadata: originalSESEvent.complaint || {},
        }
    }

    if (originalSESEvent.eventType === "Bounce") {
        const bounceType = originalSESEvent.bounce?.bounceType || "Permanent"
        const bounceRecipient = getBounceRecipient(originalSESEvent)
        const metadata = {
            bounceType,
            bounceSubType: originalSESEvent.bounce?.bounceSubType,
            status: bounceRecipient?.status,
            diagnosticCode: bounceRecipient?.diagnosticCode,
        }

        if (bounceType === "Transient") {
            return {
                shouldSuppress: false,
                incrementFailureCount: true,
                reason: "transient-bounce",
                source: "ses-transient-bounce",
                metadata,
            }
        }

        return {
            shouldSuppress: true,
            incrementFailureCount: false,
            reason: originalSESEvent.bounce?.bounceSubType || "permanent-bounce",
            source: "ses-permanent-bounce",
            metadata,
        }
    }

    if (originalSESEvent.eventType === "Subscription" && isGlobalUnsubscribe(originalSESEvent)) {
        return {
            shouldSuppress: true,
            incrementFailureCount: false,
            reason: originalSESEvent.subscription?.topicName || "unsubscribed",
            source: "ses-subscription",
            metadata: originalSESEvent.subscription || {},
        }
    }

    return null
}

function normalizeEventTimestamp(value: string | Date | undefined, fallback = new Date()) {
    if (!value) return fallback
    if (value instanceof Date) return value

    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? fallback : parsed
}

function getEventTimestamp(event: SESEventPayload) {
    return event.open?.timestamp
        || event.click?.timestamp
        || event.delivery?.timestamp
        || event.bounce?.timestamp
        || event.complaint?.timestamp
        || event.deliveryDelay?.timestamp
        || event.subscription?.timestamp
        || event.failure?.timestamp
        || event.send?.timestamp
        || event.mail.timestamp
}

function normalizeSESTags(event: SESEventPayload) {
    const tags = event.mail?.tags
    if (!tags || typeof tags !== "object") return {}

    return Object.fromEntries(
        Object.entries(tags)
            .map(([key, value]) => [
                key,
                (Array.isArray(value) ? value : [value])
                    .map(String)
                    .filter(Boolean),
            ])
            .filter(([, values]) => values.length > 0)
    )
}

function getRecipientDomain(recipient: string) {
    const domain = recipient.split("@")[1]
    return domain || undefined
}

function getRawSESTags(event: SESEventPayload | null) {
    const tags = (event?.mail as any)?.tags
    if (!tags || typeof tags !== "object") return []

    return Object.entries(tags).flatMap(([name, value]) => {
        const values = (Array.isArray(value) ? value : [value])
            .map(String)
            .filter(Boolean)

        if (name === "mailgun-tag" || name === "mailgun-tags" || name === "tag") {
            return values
        }

        if (DEFAULT_MAILGUN_TAGS.includes(name) && values.some((item) => item === "true" || item === "1")) {
            return [name]
        }

        return []
    })
}

function getEventTags(tags: string[], event: SESEventPayload | null) {
    return Array.from(new Set([
        ...tags,
        ...getRawSESTags(event),
    ]))
}

function getEventLogLevel(type: string) {
    if (type === "failed" || type === "complained") return "error"
    if (type === "unsubscribed") return "warn"
    return "info"
}

function parseSmtpCode(value: unknown, fallback: number) {
    const match = String(value || "").match(/\b([245]\d{2})\b/)
    if (!match) return fallback

    const parsed = Number(match[1])
    return Number.isFinite(parsed) ? parsed : fallback
}

function getBounceRecipient(event: SESEventPayload) {
    return event.bounce?.bouncedRecipients?.[0]
}

function getDelayRecipient(event: SESEventPayload) {
    return event.deliveryDelay?.delayedRecipients?.[0]
}

function truncateMailgunError(value: unknown, fallback: string) {
    const message = String(value || fallback)
    return message.slice(0, 2000)
}

function isGlobalUnsubscribe(event: SESEventPayload) {
    const prefs = event.subscription?.newTopicPreferences ?? event.subscription
    return prefs?.unsubscribeAll === true
}

export function parseNotificationEvent(messageId: string, inputEvent: string): NotificationEvent {
    const envelope: EventEnvelope = JSON.parse(inputEvent)
    const event = unwrapSnsEvent(envelope)
    const mailgunType = event.eventType === "Subscription" && isGlobalUnsubscribe(event)
        ? "Unsubscribed" : awsToMailgunType[event.eventType] || "unknown"

    return {
        // SNS retries can create different SQS messages for the same notification.
        // Do not deduplicate by SES message/type: repeated opens/clicks are valid events.
        notificationId: envelope.Type === "Notification" && typeof envelope.MessageId === "string"
            ? `sns:${envelope.MessageId}`
            : messageId,
        type: String(mailgunType).toLocaleLowerCase(),
        messageId: event.mail.messageId.replace(/^<|>$/g, "").split("@")[0],
        timestamp: normalizeEventTimestamp(getEventTimestamp(event), new Date()),
        tags: normalizeSESTags(event),
        destination: event.mail.destination?.length === 1 ? event.mail.destination[0] : undefined,
        raw: inputEvent,
    }
}

type Metadata = ReturnType<typeof getEventMetadata>
type MailgunEventPayload = Pick<NewsletterNotifications,
    "id" | "type" | "messageId" | "timestamp" | "created" | "rawEvent"> & {
    newsletter: {
        toEmail: string
        newsletterBatch: Pick<NewsletterBatch, "id" | "batchId" | "fromEmail"> &
            ({ metadata: Metadata } | { contents: string })
    }
}

export function formatAsMailgunEvent(event: MailgunEventPayload[], url: string) {
    // A Ghost campaign can span multiple batches. Never share parsed contents across requests.
    const parsed = new Map<string, Metadata>()
    const format = (event: MailgunEventPayload) => {
        const eventTimestamp = (event.timestamp || event.created).getTime()
        const originalSESEvent = tryUnwrapSnsEvent(event.rawEvent)
        const eventType = originalSESEvent?.eventType
        const batch = event.newsletter.newsletterBatch
        let metadata: Metadata
        if ("metadata" in batch) {
            metadata = batch.metadata
        } else {
            metadata = parsed.get(batch.id) ?? getEventMetadata(batch.contents, batch.fromEmail)
            if (batch.id) parsed.set(batch.id, metadata)
        }
        const emailId = event.newsletter.newsletterBatch.batchId
        const recipient = event.newsletter.toEmail
        const from = metadata.fromEmail ?? batch.fromEmail
        const subject = metadata.subject
        const out = {
            event: event.type,
            id: `${event.id}-${event.messageId}`,
            "log-level": getEventLogLevel(event.type),
            timestamp: Math.floor(eventTimestamp / 1000),
            recipient,
            "recipient-domain": getRecipientDomain(recipient),
            tags: getEventTags(metadata.tags, originalSESEvent),
            campaigns: [],
            envelope: {
                sender: from,
                transport: "ses",
                targets: recipient,
            },
            flags: {
                "is-routed": false,
                "is-authenticated": true,
                "is-system-test": false,
                "is-test-mode": metadata.testMode,
            },
            "user-variables": {
                "email-id": emailId,
            },
            message: {
                attachments: [],
                headers: {
                    "message-id": emailId,
                    "x-ses-message-id": event.messageId,
                    "to": recipient,
                    "from": from,
                    ...(subject ? { "subject": subject } : {}),
                },
            },
        } as MailgunEvents

        if (originalSESEvent && eventType == "Delivery") {
            out["delivery-status"] = {
                code: parseSmtpCode(originalSESEvent.delivery?.smtpResponse, 250),
                message: originalSESEvent.delivery?.smtpResponse || "Delivered",
                description: originalSESEvent.delivery?.smtpResponse || "Delivered",
                "enhanced-code": null,
            }
        }

        if (originalSESEvent && eventType == "Bounce") {
            const isTransientBounce = originalSESEvent.bounce?.bounceType === "Transient"
            const bounceRecipient = getBounceRecipient(originalSESEvent)
            const diagnostic = bounceRecipient?.diagnosticCode || originalSESEvent.bounce?.bounceSubType || originalSESEvent.bounce?.bounceType
            out["severity"] = isTransientBounce ? "temporary" : "permanent"
            out["reason"] = isTransientBounce ? "temporary-bounce" : "suppress-bounce"
            out["delivery-status"] = {
                code: parseSmtpCode(bounceRecipient?.diagnosticCode || bounceRecipient?.status, isTransientBounce ? 400 : 605),
                message: truncateMailgunError(diagnostic, isTransientBounce ? "Temporary bounce" : "Permanent bounce"),
                description: truncateMailgunError(diagnostic, isTransientBounce ? "Temporary bounce" : "Permanent bounce"),
                "enhanced-code": bounceRecipient?.status || null,
                "attempt-no": 1,
            }
        }

        if (originalSESEvent && eventType == "DeliveryDelay") {
            const delayRecipient = getDelayRecipient(originalSESEvent)
            out["reason"] = originalSESEvent.deliveryDelay?.delayType || "delivery-delay"
            out["delivery-status"] = {
                code: parseSmtpCode(delayRecipient?.status, 400),
                message: originalSESEvent.deliveryDelay?.delayType || "Delivery delayed",
                description: originalSESEvent.deliveryDelay?.delayType || "Delivery delayed",
                "enhanced-code": delayRecipient?.status || null,
                "attempt-no": 1,
            }
        }

        if (originalSESEvent && (eventType === "Reject" || eventType === "RenderingFailure" || eventType === "Rendering Failure")) {
            const errorMessage = originalSESEvent.reject?.reason || originalSESEvent.failure?.errorMessage || "Rejected"
            out["severity"] = "permanent"
            out["reason"] = errorMessage
            out["delivery-status"] = {
                code: 550,
                message: truncateMailgunError(errorMessage, "Rejected"),
                description: truncateMailgunError(errorMessage, "Rejected"),
                "enhanced-code": null,
            }
        }

        if (originalSESEvent && eventType == "Complaint") {
            out["severity"] = "permanent"
            out["reason"] = originalSESEvent.complaint?.complaintFeedbackType || "complained"
        }

        if (originalSESEvent && eventType === "Subscription" && isGlobalUnsubscribe(originalSESEvent)) {
            out["severity"] = "permanent"
            out["reason"] = originalSESEvent.subscription?.topicName || "unsubscribed"
        }

        if (originalSESEvent && eventType == "Click" && originalSESEvent.click?.link) {
            out["url"] = originalSESEvent.click.link
        }

        if (originalSESEvent && eventType == "Open" && (originalSESEvent.open?.ipAddress || originalSESEvent.open?.userAgent)) {
            out["client-info"] = {
                "client-ip": originalSESEvent.open?.ipAddress,
                "user-agent": originalSESEvent.open?.userAgent,
            }
        }

        if (originalSESEvent && eventType == "Click" && (originalSESEvent.click?.ipAddress || originalSESEvent.click?.userAgent)) {
            out["client-info"] = {
                "client-ip": originalSESEvent.click?.ipAddress,
                "user-agent": originalSESEvent.click?.userAgent,
            }
        }

        return out
    }

    const nextPage = (() => {
        try {
            const nextUrl = new URL(url)
            return nextUrl.searchParams.get("page") || nextUrl.searchParams.get("start") || "0"
        } catch {
            return "0"
        }
    })()

    return {
        items: event.map(format),
        paging: { next: url },
        pages: { next: { page: nextPage } },
    }
}
