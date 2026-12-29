// Ghost normally repeats "to". Some Mailgun clients send one comma-separated list.
export function splitAddresses(value: unknown): string[] {
    const addresses: string[] = []
    for (const item of Array.isArray(value) ? value : [value]) {
        const source = String(item ?? "")
        let start = 0, quoted = false
        for (let i = 0; i <= source.length; i++) {
            if (i === source.length || (!quoted && source[i] === ",")) {
                const part = source.slice(start, i).trim()
                if (part) addresses.push(part)
                start = i + 1
            } else if (quoted && source[i] === "\\") {
                if (i + 1 < source.length) i++
            } else if (source[i] === '"') quoted = !quoted
        }
    }
    return addresses
}

export function normalizeEmailAddress(value: unknown) {
    const raw = String(value || "").trim()
    const address = raw.match(/<([^<>]+)>/)?.[1] || raw
    return address.trim().toLowerCase()
}

export function uniqueNormalizedEmails(values: unknown[]) {
    return Array.from(new Set(values.map(normalizeEmailAddress).filter(Boolean)))
}
