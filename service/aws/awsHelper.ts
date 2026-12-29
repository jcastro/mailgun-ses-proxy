import { SESv2Client } from "@aws-sdk/client-sesv2"
import { SQSClient } from "@aws-sdk/client-sqs"

export const QUEUE_URL = {
    NEWSLETTER: process.env.NEWSLETTER_QUEUE,
    NEWSLETTER_NOTIFICATION: process.env.NEWSLETTER_NOTIFICATION_QUEUE,
    SYSTEM_NOTIFICATION: process.env.TRANSACTIONAL_NOTIFICATION_QUEUE
}

let _sesNewsletterClient: SESv2Client | null = null
let _sesSystemClient: SESv2Client | null = null
let _sqsClient: SQSClient | null = null

function parseRegionList(value: string | undefined) {
    return (value || "").split(",").map(s => s.trim()).filter(Boolean)
}

export function sesNewsletterClient() {
    if (_sesNewsletterClient) return _sesNewsletterClient
    const regions = parseRegionList(process.env.SES_REGION)
    if (!regions.length) throw new Error("env variable SES_REGION not found")
    const region = regions[Math.floor(Math.random() * regions.length)];
    // SES send operations have no idempotency token. Never replay an ambiguous
    // POST inside the SDK, bypassing our persistent recipient reservations.
    _sesNewsletterClient = new SESv2Client({ region, maxAttempts: 1 })
    return _sesNewsletterClient
}

export const sesSystemClient = () => {
    if (_sesSystemClient) return _sesSystemClient
    const regions = parseRegionList(process.env.SES_REGION)
    const region = process.env.SES_TRANSACTIONAL_REGION || regions[0]
    if (!region) throw new Error("env SES_TRANSACTIONAL_REGION is not defined")
    _sesSystemClient = new SESv2Client({ region, maxAttempts: 1 })
    return _sesSystemClient
}

export const sqsClient = () => {
    if (_sqsClient) return _sqsClient
    const region = process.env.SQS_REGION
    if (!region) throw new Error("env SQS_REGION is not defined")
    _sqsClient = new SQSClient({ region })
    return _sqsClient
}
