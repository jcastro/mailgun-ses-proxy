const workerQueues = {
    "newsletter-sender": "NEWSLETTER_QUEUE",
    "newsletter-events": "NEWSLETTER_NOTIFICATION_QUEUE",
    "system-events": "TRANSACTIONAL_NOTIFICATION_QUEUE",
} as const

type WorkerStatus = { deadline: number, failures: number, stalled: number }

// The custom server and the Next route are bundled separately in the same process.
const runtime = globalThis as typeof globalThis & { proxyWorkers?: Map<string, WorkerStatus> }
const states = runtime.proxyWorkers ??= new Map<string, WorkerStatus>()

export function trackWorker(name: string, pollSeconds: number, visibilitySeconds: number) {
    const pollBudget = (pollSeconds + 15) * 1000
    const state = { deadline: Date.now() + pollBudget, failures: 0, stalled: 0 }
    states.set(name, state)
    return {
        processing() {
            state.deadline = Date.now() + Math.max(pollBudget, (visibilitySeconds + 15) * 1000)
        },
        polling() {
            state.deadline = Date.now() + pollBudget
        },
        complete(ok: boolean) {
            state.failures = ok ? 0 : state.failures + 1
        },
        // An empty poll proves connectivity, not that failed work recovered.
        progress(advanced: boolean) {
            state.stalled = advanced ? 0 : state.stalled + 1
            return state.stalled
        },
    }
}

export function workersReady() {
    return Object.entries(workerQueues).every(([name, env]) => {
        if (!process.env[env]) return true
        const status = states.get(name)
        return !!status && status.failures < 3 && status.stalled < 3 && Date.now() <= status.deadline
    })
}
