import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { releaseNotificationPath } from '@/lib/Marketplace/releaseNotification.ts'
import * as logging from '@/server/Logging/logger.ts'
import * as rateLimit from '@/server/RateLimit/rateLimit.service.ts'
import { GitHubActionsOidcAuthenticationError } from '@/server/Marketplace/Submissions/github-actions-oidc.service.ts'
import { releaseNotificationMaxRequestBytes } from '@/server/Marketplace/Submissions/publication-http-policy.ts'
import * as authentication from '@/server/Marketplace/Submissions/release-notification-auth.service.ts'

const acceptReleaseNotificationService = mock(async (_input: unknown) => true)
mock.module(
    '@/server/Marketplace/Submissions/release-notification.service.ts',
    () => ({
        acceptReleaseNotificationService,
    }),
)

const { handleReleaseNotificationRequest } =
    await import('@/server/Marketplace/Submissions/release-notification-http.service.ts')

const origin = 'https://marketplace.example.test'
const originalOrigin = process.env.ORIGIN
const payload = {
    registrationId: '79c8fc54-0b41-48e9-998d-74b1136babff',
    releaseId: '9007199254740997',
}
const identity = {
    repositoryId: '9007199254740993',
    repositoryOwnerId: '9007199254740995',
}

function request(
    options: RequestInit = {},
    pathname = releaseNotificationPath,
) {
    return new Request(new URL(pathname, origin), {
        method: 'POST',
        body: JSON.stringify(payload),
        ...options,
        headers: {
            'content-type': 'application/json',
            ...options.headers,
        },
    })
}

async function expectRefusal(response: Response) {
    expect(response.status).toBe(403)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-robots-tag')).toBe(
        'noindex, nofollow, nosnippet',
    )
    expect(await response.json()).toEqual({ error: 'requestDenied' })
}

beforeEach(() => {
    process.env.ORIGIN = origin
    acceptReleaseNotificationService.mockClear()
    spyOn(rateLimit, 'enforceRateLimit').mockResolvedValue(undefined)
    spyOn(
        authentication,
        'authenticateReleaseNotificationService',
    ).mockResolvedValue(identity)
})

afterEach(() => {
    if (originalOrigin === undefined) delete process.env.ORIGIN
    else process.env.ORIGIN = originalOrigin
    mock.restore()
})

test('returns 202 only after accepting the release under the verified identity', async () => {
    const response = await handleReleaseNotificationRequest({
        request: request(),
    })

    expect(response.status).toBe(202)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-robots-tag')).toBe(
        'noindex, nofollow, nosnippet',
    )
    expect(await response.json()).toEqual({ accepted: true })
    expect(acceptReleaseNotificationService).toHaveBeenCalledWith({
        ...payload,
        ...identity,
    })
    expect(rateLimit.enforceRateLimit).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
            scope: 'marketplace-release-events-repository',
            identifiers: [identity.repositoryId],
            includeClientIp: false,
        }),
    )
})

test.each([
    ['browser origin', { headers: { origin: 'https://evil.example.test' } }],
    [
        'browser fetch metadata',
        { headers: { origin, 'sec-fetch-site': 'cross-site' } },
    ],
    ['other method', { method: 'PUT' }],
    ['incorrect content type', { headers: { 'content-type': 'text/plain' } }],
    [
        'oversized declared body',
        {
            headers: {
                'content-length': String(
                    releaseNotificationMaxRequestBytes + 1,
                ),
            },
        },
    ],
    [
        'oversized streamed body',
        { body: ' '.repeat(releaseNotificationMaxRequestBytes + 1) },
    ],
    ['malformed JSON', { body: '{invalid' }],
    [
        'malformed registration ID',
        { body: JSON.stringify({ ...payload, registrationId: 'wrong' }) },
    ],
    [
        'numeric release ID',
        { body: JSON.stringify({ ...payload, releaseId: 123 }) },
    ],
    [
        'additional unverified repository ID',
        { body: JSON.stringify({ ...payload, repositoryId: '123' }) },
    ],
] satisfies [string, RequestInit][])(
    'refuses %s before authentication',
    async (_name, options) => {
        await expectRefusal(
            await handleReleaseNotificationRequest({
                request: request(options),
            }),
        )
        expect(
            authentication.authenticateReleaseNotificationService,
        ).not.toHaveBeenCalled()
        expect(acceptReleaseNotificationService).not.toHaveBeenCalled()
    },
)

test('refuses nearby paths, rate-limited requests, and unverified or mismatched identities', async () => {
    await expectRefusal(
        await handleReleaseNotificationRequest({
            request: request({}, releaseNotificationPath + '/'),
        }),
    )
    spyOn(rateLimit, 'enforceRateLimit').mockRejectedValueOnce(
        new rateLimit.RateLimitError(30),
    )
    await expectRefusal(
        await handleReleaseNotificationRequest({ request: request() }),
    )
    expect(
        authentication.authenticateReleaseNotificationService,
    ).not.toHaveBeenCalled()

    spyOn(
        authentication,
        'authenticateReleaseNotificationService',
    ).mockRejectedValueOnce(new GitHubActionsOidcAuthenticationError())
    await expectRefusal(
        await handleReleaseNotificationRequest({ request: request() }),
    )
    expect(acceptReleaseNotificationService).not.toHaveBeenCalled()

    acceptReleaseNotificationService.mockResolvedValueOnce(false)
    await expectRefusal(
        await handleReleaseNotificationRequest({ request: request() }),
    )
    expect(acceptReleaseNotificationService).toHaveBeenCalledTimes(1)
})

test('returns a private retry signal when the receipt write fails', async () => {
    const warn = spyOn(logging, 'logWarn').mockImplementation(() => undefined)
    acceptReleaseNotificationService.mockRejectedValueOnce(
        new Error('synthetic database write details'),
    )

    const response = await handleReleaseNotificationRequest({
        request: request(),
    })

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('3')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-robots-tag')).toBe(
        'noindex, nofollow, nosnippet',
    )
    expect(await response.json()).toEqual({ error: 'requestUnavailable' })
    expect(warn).toHaveBeenCalledWith('marketplace.release_events.unavailable')
})
