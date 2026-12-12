import pino from 'pino';

function resolveLogLevel() {
    const envLevel = process.env.LOG_LEVEL
    if (envLevel) return envLevel
    return process.env.NODE_ENV != "production" ? "debug" : "info"
}

function safeError(value: unknown) {
    if (!value || typeof value !== "object") return { name: "Error" }
    const error = value as { name?: unknown, code?: unknown, $metadata?: { httpStatusCode?: number } }
    const identifier = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : undefined
    return {
        name: identifier(error.name) ?? "Error",
        code: identifier(error.code),
        status: typeof error.$metadata?.httpStatusCode === "number" ? error.$metadata.httpStatusCode : undefined,
    }
}

// SDK/ORM errors can contain the full request, raw addresses and database values.
export const loggerOptions: pino.LoggerOptions = {
    level: resolveLogLevel(),
    serializers: { err: safeError, error: safeError },
    redact: {
        paths: [
            "email", "to", "toEmail", "fromEmail", "subject", "recipient", "recipients", "recipientData",
            "message", "queueUrl", "body", "Body", "ReceiptHandle", "authorization", "headers.authorization",
            "password", "token", "apiKey", "rawEvent", "contents",
        ],
        remove: true,
    },
}

const logger = pino(loggerOptions, pino.destination({ sync: true }))

export default logger.child({ app: "mailgun-ses-proxy" });
