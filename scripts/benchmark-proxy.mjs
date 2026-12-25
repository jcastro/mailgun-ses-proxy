// Synthetic CPU costs only. No database or AWS clients, no call to send.
import assert from "node:assert/strict"
import {
    buildBulkTemplate, classifyNotificationSuppression, parseNotificationEvent,
    prepareBulkEmailRequest, preparePayloadIterator,
} from "../lib/core/aws-utils.ts"

const raw = JSON.stringify({
    Type: "Notification", MessageId: "notification",
    Message: JSON.stringify({
        eventType: "Delivery", mail: { messageId: "ses", tags: { siteId: ["test"] } },
        delivery: { timestamp: "2026-01-02T03:04:05Z", smtpResponse: "250 ok" },
    }),
})
const to = Array.from({ length: 5000 }, (_, i) => i + "@example.org")
const sample = {
    to, subject: "Dear %recipient.name%", html: "x".repeat(100_000) + "%recipient.name%",
    "recipient-variables": Object.fromEntries(to.map(email => [email, {
        name: "Reader", list_unsubscribe: "https://example.org", id: 1, uuid: "test", extra: 2,
    }])),
}

function measure() {
    Bun.gc(true)
    let suppressed = 0, rendered = 0, bulk = 0
    const start = performance.now()
    for (let i = 0; i < 25_000; i++) {
        if (classifyNotificationSuppression(parseNotificationEvent("sqs", raw))) suppressed++
    }
    const parsed = performance.now()
    for (const mail of preparePayloadIterator(sample, "test")) {
        if (mail.request.Content.Simple.Body.Html.Data.length === 100_006) rendered++
    }
    const ready = performance.now()
    const template = buildBulkTemplate(sample)
    let pending = []
    for (const mail of preparePayloadIterator(sample, "test", { deferContent: true })) {
        pending.push(mail)
        if (pending.length === 10) {
            bulk += prepareBulkEmailRequest(sample, pending, template).BulkEmailEntries.length
            pending = []
        }
    }
    const end = performance.now()
    assert.equal(suppressed, 0)
    assert.equal(rendered, to.length)
    assert.equal(bulk, to.length)
    return { notifications: parsed - start, individual: ready - parsed, bulk: end - ready }
}

for (let i = 0; i < 2; i++) measure()
const runs = Array.from({ length: 7 }, measure)
console.log("Bun", Bun.version, "median of", runs.length, "runs (ms)")
for (const name of Object.keys(runs[0])) {
    const times = runs.map(run => run[name]).sort((a, b) => a - b)
    console.log(name, times[Math.floor(times.length / 2)].toFixed(2))
}
