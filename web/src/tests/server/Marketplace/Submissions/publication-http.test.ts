import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { catalogPublisherWorkflow } from '@/lib/Marketplace/catalogPublication.ts'
import { catalogWithdrawalCapabilityHeader } from '@/lib/Marketplace/catalogWithdrawal.ts'
import * as rateLimit from '@/server/RateLimit/rateLimit.service.ts'
import * as withdrawals from '@/server/Marketplace/Submissions/app-withdrawal.service.ts'
import { handleCatalogPublicationRequest } from '@/server/Marketplace/Submissions/publication-http.service.ts'
import * as authentication from '@/server/Marketplace/Submissions/publisher-auth.service.ts'
import * as receipts from '@/server/Marketplace/Submissions/publisher-replay.service.ts'
import * as publication from '@/server/Marketplace/Submissions/publication.service.ts'
import { SubmissionConflictError } from '@/server/Marketplace/Submissions/submission-store.service.ts'

const verified = {
    run: {
        repositoryId: pipeline.repositoryId,
        workflowCommit: 'a'.repeat(40),
        workflowPath: catalogPublisherWorkflow,
        runId: '18234567890',
        attempt: 2,
    },
    jti: 'publication-request-1',
    issued: 1_999_999_700,
    expires: 2_000_000_000,
}

function send(body: BodyInit, headers?: Record<string, string>) {
    return handleCatalogPublicationRequest({
        request: new Request('https://marketplace.example.test', {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/json', ...headers },
        }),
    })
}

async function expectRefusal(response: Response) {
    expect(response.status).toBe(403)
    expect(Object.fromEntries(response.headers)).toEqual({
        'cache-control': 'no-store',
        'content-type': 'application/json;charset=utf-8',
        'x-robots-tag': 'noindex, nofollow, nosnippet',
    })
    expect(await response.json()).toEqual({ error: 'requestDenied' })
}

afterEach(() => mock.restore())

test('requires admission before reading the body or checking identity', async () => {
    const enforce = spyOn(rateLimit, 'enforceRateLimit').mockRejectedValue(
        new rateLimit.RateLimitError(30),
    )
    const authenticate = spyOn(
        authentication,
        'authenticateCatalogPublisherService',
    )
    const queue = spyOn(publication, 'listCatalogPublicationWorkService')
    const request = new Request('https://marketplace.example.test', {
        method: 'POST',
        body: JSON.stringify({ operation: 'queue' }),
        headers: { 'content-type': 'application/json' },
    })
    await expectRefusal(await handleCatalogPublicationRequest({ request }))
    expect(enforce).toHaveBeenCalledTimes(1)
    expect(request.bodyUsed).toBe(false)
    expect(authenticate).not.toHaveBeenCalled()
    expect(queue).not.toHaveBeenCalled()
})

test('checks declared and streamed body size before checking identity', async () => {
    spyOn(rateLimit, 'enforceRateLimit').mockResolvedValue(undefined)
    const authenticate = spyOn(
        authentication,
        'authenticateCatalogPublisherService',
    )
    const body = JSON.stringify({ operation: 'queue' })
    await expectRefusal(await send(body, { 'content-length': '262145' }))
    await expectRefusal(await send(' '.repeat(262145)))
    await expectRefusal(await send('{}'))
    expect(authenticate).not.toHaveBeenCalled()
})

test('uses the same refusal for identity, receipt and operation failures', async () => {
    spyOn(rateLimit, 'enforceRateLimit').mockResolvedValue(undefined)
    const authenticate = spyOn(
        authentication,
        'authenticateCatalogPublisherService',
    )
        .mockRejectedValueOnce(
            new authentication.PublisherAuthenticationError(),
        )
        .mockResolvedValue(verified)
    const consume = spyOn(receipts, 'consumeCatalogPublisherTokenService')
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true)
    const queue = spyOn(publication, 'listCatalogPublicationWorkService')
        .mockRejectedValueOnce(new SubmissionConflictError())
        .mockResolvedValue([])
    const body = JSON.stringify({ operation: 'queue' })
    await expectRefusal(await send(body))
    expect(consume).not.toHaveBeenCalled()
    await expectRefusal(await send(body))
    expect(queue).not.toHaveBeenCalled()
    await expectRefusal(await send(body))
    const accepted = await send(body)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ items: [] })
    expect(authenticate).toHaveBeenCalledTimes(4)
    expect(consume).toHaveBeenCalledWith(
        verified.jti,
        verified.issued,
        verified.expires,
    )
    expect(queue).toHaveBeenCalledTimes(2)
})

test('serves withdrawal work only to publishers that support the extended queue', async () => {
    spyOn(rateLimit, 'enforceRateLimit').mockResolvedValue(undefined)
    spyOn(
        authentication,
        'authenticateCatalogPublisherService',
    ).mockResolvedValue(verified)
    spyOn(receipts, 'consumeCatalogPublisherTokenService').mockResolvedValue(
        true,
    )
    const queue = spyOn(
        publication,
        'listCatalogPublicationWorkService',
    ).mockResolvedValue([])
    const pending = {
        appId: 'rentnerproxy.greeting',
        requestedAt: '2026-11-22T15:37:00.000Z',
    }
    const appQueue = spyOn(
        withdrawals,
        'listPendingAppWithdrawalsService',
    ).mockResolvedValue([pending])
    const body = JSON.stringify({ operation: 'queue' })
    expect(await (await send(body)).json()).toEqual({ items: [] })
    expect(queue).toHaveBeenCalledWith(false)
    expect(appQueue).not.toHaveBeenCalled()
    const modern = await send(body, {
        [catalogWithdrawalCapabilityHeader]: '1',
    })
    expect(await modern.json()).toEqual({ items: [], withdrawals: [pending] })
})
