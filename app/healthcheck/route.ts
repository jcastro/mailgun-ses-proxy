import { databaseReady } from "@/lib/core/database-health"
import { workersReady } from "@/lib/core/worker-health"

export const dynamic = "force-dynamic"

export async function GET() {
    const status = workersReady() && await databaseReady() ? 200 : 503
    return Response.json({ timestamp: new Date(), status }, {
        status,
        headers: { "Cache-Control": "no-store" },
    })
}
