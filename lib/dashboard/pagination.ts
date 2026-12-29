function positiveInteger(raw: string | null, fallback: number) {
    if (!raw || !/^-?\d+$/.test(raw)) return fallback
    const n = Number(raw)
    return Number.isSafeInteger(n) ? Math.max(1, n) : fallback
}

export function dashboardPage(params: URLSearchParams, errors = false) {
    const limit = Math.min(100, positiveInteger(params.get(errors ? "errorLimit" : "limit"), errors ? 50 : 20))
    const page = positiveInteger(params.get(errors ? "errorPage" : "page"), 1)
    // An individually valid page number can still overflow Prisma's integer offset.
    return { page: (page - 1) * limit <= 2_147_483_647 ? page : 1, limit }
}
