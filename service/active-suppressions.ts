import { normalizeEmailAddress } from "../lib/core/email-address"

type Omission = { reason: string, source: string, failureCount: number }
const active = new Set<SuppressionWatch>()

// Both SQS workers run in one process. Keep only changes committed during a
// batch, including events that race with its initial database snapshot.
export class SuppressionWatch {
    readonly updates = new Map<string, Omission>()
    skipped = 0

    constructor(readonly siteId: string) {
        active.add(this)
    }

    close() {
        active.delete(this)
        this.updates.clear()
    }
}

export function suppressionCommitted(row: Omission & { siteId: string, email: string }) {
    for (const batch of active) {
        if (row.siteId !== batch.siteId) continue
        const { reason, source, failureCount } = row
        batch.updates.set(normalizeEmailAddress(row.email), { reason, source, failureCount })
    }
}
