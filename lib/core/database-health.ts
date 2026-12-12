import { prisma } from "../database"

let active: Promise<boolean> | undefined
let expires = 0
let healthy = false

// A public probe must not create one connection per request during an outage.
export function databaseReady() {
    if (active) return active
    if (Date.now() < expires) return Promise.resolve(healthy)

    let timeout: ReturnType<typeof setTimeout>
    const limit = new Promise<boolean>(resolve => {
        timeout = setTimeout(() => resolve(false), 2000)
        timeout.unref?.()
    })
    const query = Promise.resolve().then(() => prisma.$queryRaw`SELECT 1`).then(
        () => true,
        () => false,
    )
    active = Promise.race([query, limit]).then(ok => {
        clearTimeout(timeout)
        healthy = ok
        expires = Date.now() + 2000
        // Keep the result shared even after timeout until the real query has settled.
        void query.then(() => { active = undefined })
        return ok
    })
    return active
}
