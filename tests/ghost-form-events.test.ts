import { describe, expect, it, vi } from "vitest"
import { POST } from "@/app/v3/[siteId]/messages/route"
import { classifyNotificationSuppression, parseNotificationEvent, prepareBulkEmailRequest, preparePayload } from "@/lib/core/aws-utils"
import { validateNewsletterMessage } from "@/service/newsletter-service"

vi.unmock("@/service/newsletter-service")
const h = vi.hoisted(() => ({ create: vi.fn(async () => ({ id: "batch" })), sqs: vi.fn(async () => ({})) }))
vi.mock("@/service/aws/awsHelper", () => ({
    sqsClient: () => ({ send: h.sqs }), QUEUE_URL: { NEWSLETTER: "fake" },
}))
vi.mock("@/service/database/db", () => ({
    shouldPersistNewsletterFormattedContents: () => false, createNewsletterBatchEntry: h.create,
}))

const batch = (n = 10, prefix = "a") => ({
    to: Array.from({ length: n }, (_, i) => prefix + i + "@example.org"),
    from: "sender@example.org", subject: "Example", text: "Test",
    "v:email-id": "0123456789abcdef01234567",
})

async function submitForm(value: string) {
    const form = new FormData()
    const { from, to, text } = batch(1)
    form.set("from", from)
    form.set("to", to[0])
    form.set("text", text)
    form.set("subject", "Hi %recipient.name%")
    form.set("recipient-variables", value)
    const request = new Request("https://example.org/v3/example/messages", { method: "POST", body: form })
    const response = await POST(request, { params: Promise.resolve({ siteId: "example" }) })
    return response.status
}


describe("Ghost input and event contract", () => {
    it.each(["{", "null", "false", "[]", '{"a0@example.org":[]}', '{"a0@example.org":null}'])(
        "rejects malformed recipient maps before any writes: %s", async value => {
            vi.clearAllMocks()
            expect(await submitForm(value)).toBe(400)
            expect(h.create).not.toHaveBeenCalled()
            expect(h.sqs).not.toHaveBeenCalled()
        })
    it("accepts Ghost's JSON form and preserves one-click links with names and case variations", async () => {
        expect(await submitForm('{"a0@example.org":{"name":"Hi"}}')).toBe(200)
        const input = {
            ...batch(1), to: '"Doe, Jane" <A0@example.org>, other@example.org',
            "h:List-Unsubscribe": "<%recipient.list_unsubscribe%>, <%tag_unsubscribe_email%>",
            "h:List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "recipient-variables": {
                "a0@example.org": { list_unsubscribe: "https://example.org/a" },
                "other@example.org": { list_unsubscribe: "https://example.org/b" },
            },
        }
        validateNewsletterMessage(input)
        const rows = preparePayload(input, "site")
        expect(rows).toHaveLength(2)
        expect(rows.map(row => row.request.Content?.Simple?.Headers?.find(h => h.Name === "List-Unsubscribe")?.Value))
            .toEqual(["<https://example.org/a>", "<https://example.org/b>"])
        expect(() => validateNewsletterMessage({ ...input, "recipient-variables": {} })).toThrow()
    })
    it("produces identical replacement data for null in single and bulk requests", () => {
        const input = { ...batch(2), subject: "Hi %recipient.name%",
            "recipient-variables": JSON.stringify({ "a0@example.org": { name: null } }) }
        const prepared = preparePayload(input, "example")
        expect(prepared[0].request.Content?.Simple?.Subject?.Data).toBe("Hi ")
        const entry = prepareBulkEmailRequest(input, prepared)?.BulkEmailEntries?.[0]
        const data = entry?.ReplacementEmailContent?.ReplacementTemplate?.ReplacementTemplateData
        expect(JSON.parse(data!)).toEqual({ name: "" })
    })

    it("never treats a topic OptIn as a suppression candidate", () => {
        const prefs = (subscriptionStatus: string) => ({
            unsubscribeAll: false, topicSubscriptionStatus: [{ topicName: "news", subscriptionStatus }],
        })
        const event = parseNotificationEvent("example", JSON.stringify({
            eventType: "Subscription", mail: { messageId: "m", tags: { siteId: ["s"], batchId: ["b"] } },
            subscription: {
                contactList: "test", oldTopicPreferences: prefs("OptOut"), newTopicPreferences: prefs("OptIn"),
            },
        }))
        expect(event.type).not.toBe("unsubscribed")
        expect(classifyNotificationSuppression(event)).toBeNull()
    })

    it("keeps template failures separate from recipient failures", () => {
        const event = parseNotificationEvent("example", JSON.stringify({
            eventType: "Rendering Failure", mail: { messageId: "m", tags: { siteId: ["s"], batchId: ["b"] } },
            failure: { templateName: "test", errorMessage: "test" },
        }))
        expect(event.type).toBe("rendering-failed")
        expect(classifyNotificationSuppression(event)).toBeNull()
    })


    it.each([true, false])("honors global opt-out and distinguishes topic changes in SNS: %s", unsubscribeAll => {
        const Message = JSON.stringify({ eventType: "Subscription", mail: { messageId: "m" },
            subscription: { newTopicPreferences: { unsubscribeAll,
                topicSubscriptionStatus: [{ topicName: "updates", subscriptionStatus: "OptOut" }] } } })
        const event = parseNotificationEvent("example", JSON.stringify({ Type: "Notification", Message }))
        expect(event.type === "unsubscribed").toBe(unsubscribeAll)
        expect(!!classifyNotificationSuppression(event)).toBe(unsubscribeAll)
    })
})
