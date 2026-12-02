const bodyTimeoutMs = 10_000

export async function readBoundedJsonRequest(
    request: Request,
    maxBytes: number,
): Promise<unknown> {
    const contentType = request.headers
        .get('content-type')
        ?.split(';')[0]
        ?.trim()
        .toLowerCase()
    const length = request.headers.get('content-length')
    if (
        contentType !== 'application/json' ||
        !request.body ||
        (length !== null &&
            (!/^\d+$/.test(length) || Number(length) > maxBytes))
    )
        return undefined

    const deadline = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(bodyTimeoutMs),
    ])
    const reader = request.body.getReader()
    const stopReading = () => void reader.cancel().catch(() => undefined)
    deadline.addEventListener('abort', stopReading, { once: true })
    const chunks: Uint8Array[] = []
    let size = 0
    try {
        deadline.throwIfAborted()
        for (;;) {
            // oxlint-disable-next-line no-await-in-loop -- Read one bounded chunk at a time.
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > maxBytes) return undefined
            if (value.byteLength) chunks.push(value)
        }
        deadline.throwIfAborted()
        return JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(
                Buffer.concat(chunks),
            ),
        ) as unknown
    } catch {
        return undefined
    } finally {
        deadline.removeEventListener('abort', stopReading)
        stopReading()
    }
}
