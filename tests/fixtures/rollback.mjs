// In the disposable CI database, use each image's own client and write path.
import assert from "node:assert/strict"
import { createNewsletterBatchEntry, prisma } from "./service/database/db"

const url = new URL(process.env.TEST_DATABASE_URL)
assert.equal(process.env.DATABASE_URL, process.env.TEST_DATABASE_URL)
assert.equal(url.protocol, "mysql:")
assert.equal(url.host, "127.0.0.1:3306")
assert.equal(url.username, "proxy_ci")
assert.equal(url.pathname, "/proxy_test")
assert.equal(url.search, "")
const siteId = "rollback.example.org"
const data = {
    from: "sender@example.org", to: "reader@example.org", subject: "Rehearsal",
    "v:email-id": "0123456789abcdef01234567", html: "<p>Example</p>",
}
const rows = () => prisma.newsletterBatch.findMany({ where: { siteId } })

try {
    switch (process.env.STAGE) {
        case "upgrade":
            assert.equal((await rows()).length, 0)
            await createNewsletterBatchEntry(siteId, data)
            assert.ok((await rows())[0].requestKey)
            break
        case "rollback": {
            const saved = await rows()
            assert.equal(saved.length, 1)
            assert.deepEqual(JSON.parse(saved[0].contents), data)
            await createNewsletterBatchEntry(siteId, { ...data, subject: "Legacy" })
            break
        }
        case "return": {
            await createNewsletterBatchEntry(siteId, data)
            const saved = await rows()
            assert.equal(saved.length, 2)
            assert.equal(saved.filter(row => row.requestKey && row.metadata).length, 1)
            assert.equal(JSON.parse(saved.find(row => row.metadata === null).contents).subject, "Legacy")
            break
        }
        default:
            throw new Error("Missing rollback test stage")
    }
    console.log("Rollback image OK:", process.env.STAGE)
} finally {
    await prisma.$disconnect()
}
