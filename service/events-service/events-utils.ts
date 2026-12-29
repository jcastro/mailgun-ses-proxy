import { EventsProps, QueryParams } from "@/types/default"
import { eventRows } from "./event-data"
import { formatAsMailgunEvent } from "../../lib/core/aws-utils"

const DEFAULT_GHOST_TAGS = new Set(["bulk-email", "ghost-email"])

/**
 * Generates the "next" URL for Mailgun pagination.
 */
function getNextPageUrl(params: EventsProps, nextStart: number, last?: { timestamp: Date, id: string }) {
    const baseUrl = params.url
    try {
        const url = new URL(baseUrl);
        url.searchParams.set("start", String(nextStart));
        url.searchParams.set("page", String(nextStart));
        url.searchParams.set("end", String(params.end))
        if (last) url.searchParams.set("position", [params.order, nextStart, last.timestamp.getTime(), last.id].join(":"))
        else url.searchParams.delete("position")
        return url.toString();
    } catch {
        return `${baseUrl}?start=${nextStart}`;
    }
}

// Ghost's Mailgun SDK forwards the final URL component. Keep the legacy offset
// for clients that only send a page number; never remove site or time filters.
function continuation(params: EventsProps) {
    let position: string | null
    try { position = new URL(params.url).searchParams.get("position") } catch { return }
    const match = position?.match(/^(asc|desc):(\d+):(\d{1,15}):([A-Za-z0-9_-]{1,128})$/)
    if (!match || match[1] !== params.order || Number(match[2]) !== params.start) return
    return after(params.order, new Date(Number(match[3])), match[4])
}

function after(order: EventsProps["order"], timestamp: Date, id: string) {
    const cmp = order === "asc" ? "gt" : "lt"
    return [
        { timestamp: { [cmp]: timestamp } },
        { timestamp, id: { [cmp]: id } },
    ]
}

function parseOffset(value: string | null) {
    if (!value) return 0
    const parsed = parseInt(value, 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

function parseUnixTimestamp(value: string | null, fallback: number) {
    if (!value) return fallback
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
}

function parseLimit(value: string | null) {
    const parsed = parseInt(value || "300", 10)
    if (!Number.isFinite(parsed) || parsed <= 0) return 300
    return Math.min(parsed, 1000)
}

function parseTagFilter(value: string | undefined) {
    if (!value) return []

    return value
        .split(/\s+AND\s+|\s*,\s*/i)
        .map((item) => item.trim())
        .filter(Boolean)
}

/**
 * Retrieves events from the database and formats them for Mailgun API compatibility.
 */
export async function getEmailEvents(params: EventsProps) {
    const skip = params.start || 0;
    const take = params.limit || 300;
    const requestedTags = parseTagFilter(params.tags)
    const customTags = requestedTags.filter((tag) => !DEFAULT_GHOST_TAGS.has(tag))

    // Handle Mailgun "OR" type filtering (e.g. "delivered OR opened")
    const types = params.type.match(/\s+OR\s+/i)
        ? params.type.split(/\s+OR\s+/i).map(s => s.trim().toLowerCase())
        : [params.type.toLowerCase()];

    const timeRange = {
        gt: new Date(params.begin * 1000), 
        lt: new Date(params.end * 1000) 
    };

    let position = continuation(params)
    const read = (offset: number, size: number) => eventRows({
        skip: offset,
        take: size,
        orderBy: [{ timestamp: params.order }, { id: params.order }],
        where: {
            // Delays are internal diagnostics. Exclude them before paginating Ghost's feed.
            type: { in: types, notIn: ["delayed", "rendering-failed", "subscriptionchanged"] },
            ...(position ? { OR: position } : {}),
            newsletter: { 
                newsletterBatch: {
                    siteId: params.siteId,
                    ...(customTags.length ? {
                        // Cheap candidate filter only. A matching subject, HTML
                        // fragment or partial tag is not proof of membership.
                        AND: customTags.map(tag => ({ OR: [
                            { metadata: { contains: JSON.stringify(tag) } },
                            { metadata: null, contents: { contains: JSON.stringify(tag).slice(1, -1) } },
                        ] })),
                    } : {}),
                }
            },
            timestamp: timeRange,
        },
    }, params.siteId)

    let events: Awaited<ReturnType<typeof eventRows>>
    if (!customTags.length) {
        events = await read(position ? 0 : skip, take)
    } else {
        // Offsets and limits count matches, not candidates. Seek by the last
        // scanned row internally, but expose only the last returned event.
        events = []
        let remaining = position ? 0 : skip
        const size = Math.max(64, Math.min(256, take))
        while (events.length < take) {
            const rows = await read(0, size)
            for (const row of rows) {
                const tags = row.newsletter.newsletterBatch.metadata.tags
                if (!customTags.every(tag => tags.includes(tag))) continue
                if (remaining > 0) { remaining--; continue }
                events.push(row)
                if (events.length === take) break
            }
            if (rows.length < size) break
            const last = rows[rows.length - 1]
            position = after(params.order, last.timestamp, last.id)
        }
    }

    const nextUrl = getNextPageUrl(params, skip + take, events.at(-1))
    return formatAsMailgunEvent(events, nextUrl)
}

/**
 * Validates and parses Mailgun query parameters.
 */
export function validateQueryParams(searchParams: URLSearchParams): QueryParams {
    const now = Math.floor(Date.now() / 1000);
    const event = searchParams.get("event") || "accepted OR delivered OR opened OR clicked OR failed OR unsubscribed OR complained";
    const ascending = String(searchParams.get("ascending") || "").toLowerCase();

    return {
        start: parseOffset(searchParams.get("page") || searchParams.get("start")),
        limit: parseLimit(searchParams.get("limit")),
        event,
        tags: searchParams.get("tags") || undefined,
        begin: parseUnixTimestamp(searchParams.get("begin"), 0),
        end: parseUnixTimestamp(searchParams.get("end"), now),
        order: ["1", "true", "yes"].includes(ascending) ? "asc" : "desc",
    };
}

/**
 * High-level wrapper for fetching analytics events.
 */
export async function fetchAnalyticsEvents(queryParams: QueryParams, siteId: string, url: string) {
    return getEmailEvents({
        siteId,
        type: queryParams.event,
        tags: queryParams.tags,
        begin: queryParams.begin,
        end: queryParams.end,
        order: queryParams.order,
        limit: queryParams.limit,
        start: queryParams.start,
        url,
    });
}
