import { afterAll, beforeEach, expect, test, vi } from 'bun:test'
import {
    createServerFnStub,
    type Boundary,
} from '../Admin/UserManagement/management-middleware.test.helpers.ts'
import {
    fixtureClaim,
    fixtureRequest,
} from '@/tests/server/Marketplace/Submissions/submission.fixture.ts'

const previousOrigin = process.env.ORIGIN
const origin = 'https://marketplace.example.test'
const actor = 'test-account'
const claim = fixtureClaim()
const submission = fixtureRequest(claim.id)
const id = submission.requestId
const firstRelease = {
    requestId: id,
    claimId: claim.id,
    path: submission.path,
    commit: submission.commit,
    releaseId: '1008',
    official: false,
}
const access = vi.fn(async (_action: string) => ({ userId: actor }))
const rateLimit = vi.fn(async (_input: object) => {})
const request = vi.fn<() => Request>()
const service = vi.fn(async (..._parameters: unknown[]) => ({ id }))
const requestWithdrawal = vi.fn(async (_appId: string, _actor: string) => ({
    status: 'pending',
}))
const autoUpdateStatus = vi.fn(async (_appId: string) => ({ paused: false }))
const setAutoUpdates = vi.fn(
    async (input: { paused: boolean }, _actor: string) => ({
        paused: input.paused,
    }),
)
const decide = vi.fn(
    async (
        _input: unknown,
        _actor: string,
        checkActor: () => Promise<void>,
    ) => {
        await checkActor()
        return { id }
    },
)

vi.mock('@tanstack/react-start', () => ({ createServerFn: createServerFnStub }))
vi.mock('@tanstack/react-start/server', () => ({ getRequest: request }))
vi.mock('@/server/Marketplace/account-access.service.ts', () => ({
    requireMarketplaceAccountAccessService: access,
}))
vi.mock('@/server/Marketplace/Submissions/app-withdrawal.service.ts', () => ({
    requestAppWithdrawalService: requestWithdrawal,
}))
vi.mock(
    '@/server/Marketplace/Submissions/auto-update-settings.service.ts',
    () => ({
        getAppAutoUpdateStatusService: autoUpdateStatus,
        setAppAutoUpdatesPausedService: setAutoUpdates,
    }),
)
vi.mock('@/server/Marketplace/Submissions/decision.service.ts', () => ({
    decideCandidateService: decide,
    stopSubmissionService: service,
}))
vi.mock(
    '@/server/Marketplace/Submissions/first-release-submission.service.ts',
    () => ({
        getFirstReleaseChoicesService: service,
        getFirstReleasePreviewService: service,
        submitFirstReleaseService: service,
    }),
)
vi.mock('@/server/Marketplace/Submissions/namespace.service.ts', () => ({
    listOfficialAppsService: service,
    changeOfficialAppService: service,
}))
vi.mock('@/server/Marketplace/Submissions/submit.service.ts', () => ({
    createRepositoryClaimService: service,
    listRepositoryClaimsService: service,
}))
vi.mock('@/server/Marketplace/Submissions/submission-store.service.ts', () => ({
    listSubmissionsService: service,
}))
vi.mock(
    '@/server/Marketplace/Submissions/submission-detail.service.ts',
    () => ({
        submissionDetailService: service,
    }),
)
vi.mock('@/server/RateLimit/rateLimit.service.ts', () => ({
    enforceRateLimit: rateLimit,
}))

const api = await import('@/features/Marketplace/middleware.ts')

beforeEach(() => {
    vi.clearAllMocks()
    process.env.ORIGIN = origin
    request.mockReturnValue(
        new Request(origin, {
            method: 'POST',
            headers: { origin, 'sec-fetch-site': 'same-origin' },
        }),
    )
})

afterAll(() => {
    if (previousOrigin === undefined) delete process.env.ORIGIN
    else process.env.ORIGIN = previousOrigin
})

function call(handler: object, data?: unknown) {
    return (handler as Boundary)({ data })
}

test('blocks cross-origin writes before any account lookup or action', async () => {
    request.mockReturnValue(
        new Request(origin, {
            method: 'POST',
            headers: {
                origin: 'https://another.example.test',
                'sec-fetch-site': 'cross-site',
            },
        }),
    )
    await expect(
        call(api.createSubmissionHandler, firstRelease),
    ).rejects.toThrow()
    await expect(
        call(api.requestAppWithdrawalHandler, { appId: submission.appId }),
    ).rejects.toThrow()
    expect(access).not.toHaveBeenCalled()
    expect(rateLimit).not.toHaveBeenCalled()
    expect(service).not.toHaveBeenCalled()
    expect(requestWithdrawal).not.toHaveBeenCalled()
})

test('validates, authorizes and rate limits a maintainer app withdrawal before forwarding it', async () => {
    const handler = api.requestAppWithdrawalHandler
    const args = { appId: submission.appId }
    await expect(call(handler, { appId: 'invalid' })).rejects.toThrow()
    await expect(call(handler, { ...args, actor: 'other' })).rejects.toThrow()
    expect(access).not.toHaveBeenCalled()

    access.mockRejectedValueOnce(new Error('permission denied'))
    await expect(call(handler, args)).rejects.toThrow('permission denied')
    rateLimit.mockRejectedValueOnce(new Error('rate limited'))
    await expect(call(handler, args)).rejects.toThrow('rate limited')
    expect(requestWithdrawal).not.toHaveBeenCalled()

    expect(await call(handler, args)).toEqual({ status: 'pending' })
    expect(access.mock.calls.map(([action]) => action)).toEqual(
        Array(3).fill('submit'),
    )
    expect(rateLimit).toHaveBeenCalledWith(
        expect.objectContaining({
            scope: 'marketplace-app-withdrawal',
            identifiers: [actor],
            includeClientIp: false,
        }),
    )
    expect(requestWithdrawal).toHaveBeenCalledWith(submission.appId, actor)
})

test('scopes contributor reads and edits to the authenticated actor', async () => {
    await call(api.getRepositoryClaimsHandler)
    await call(api.requestRepositoryClaimHandler, {
        repository: 'https://github.com/' + claim.repository + '.git',
    })
    await call(api.getFirstReleaseChoicesHandler, { claimId: claim.id })
    const preview = { claimId: claim.id, releaseId: firstRelease.releaseId }
    await call(api.getFirstReleaseSourceHandler, preview)
    await call(api.createSubmissionHandler, firstRelease)
    await call(api.getDeveloperSubmissionsHandler, { page: 0 })
    await call(api.getDeveloperSubmissionHandler, { id })
    await call(api.withdrawSubmissionHandler, {
        id,
        revision: 3,
        reason: 'Superseded',
    })

    expect(access.mock.calls.map(([action]) => action)).toEqual(
        Array(8).fill('submit'),
    )
    expect(service).toHaveBeenCalledWith(claim.repository, actor)
    expect(service).toHaveBeenCalledWith(claim.id, actor)
    expect(service).toHaveBeenCalledWith(preview, actor)
    expect(service).toHaveBeenCalledWith(firstRelease, actor)
    expect(service).toHaveBeenCalledWith(0, actor)
    expect(service).toHaveBeenCalledWith(id, actor)
    expect(service).toHaveBeenCalledWith(
        { id, revision: 3, reason: 'Superseded' },
        actor,
        'withdrawn',
    )
    expect(rateLimit.mock.calls.map(([options]) => options)).toContainEqual(
        expect.objectContaining({
            scope: 'marketplace-submit',
            identifiers: [actor],
            limit: 5,
        }),
    )
    expect(rateLimit).toHaveBeenCalledWith(
        expect.objectContaining({
            scope: 'marketplace-first-release-options',
            identifiers: [actor],
        }),
    )
    expect(rateLimit).toHaveBeenCalledWith(
        expect.objectContaining({
            scope: 'marketplace-first-release-source',
            identifiers: [actor],
        }),
    )
})

test('requires a published release selection and excludes hand-entered metadata', async () => {
    await expect(
        call(api.createSubmissionHandler, submission),
    ).rejects.toThrow()
    await expect(
        call(api.createSubmissionHandler, {
            ...firstRelease,
            appId: submission.appId,
        }),
    ).rejects.toThrow()
    await expect(
        call(api.requestRepositoryClaimHandler, {
            repository: 'https://github.com.example.test/' + claim.repository,
        }),
    ).rejects.toThrow()
    expect(service).not.toHaveBeenCalled()
})

test('separates review and namespace access and rechecks the approving actor', async () => {
    const decision = {
        id,
        revision: 3,
        reason: 'Reviewed',
        candidateId: '1'.repeat(64),
        action: 'approve',
    }
    await call(api.getReviewSubmissionsHandler, { page: 0 })
    await call(api.getReviewSubmissionHandler, { id })
    await call(api.reviewSubmissionHandler, decision)
    await call(api.revokeSubmissionHandler, {
        id,
        revision: 4,
        reason: 'Security issue',
    })
    await call(api.getOfficialAppsHandler)
    await call(api.setOfficialAppHandler, {
        appId: 'rentnerproxy.fixture',
        claimId: claim.id,
        revision: 0,
    })
    expect(access.mock.calls.map(([action]) => action)).toEqual([
        'review',
        'review',
        'review',
        'review',
        'review',
        'assignNamespace',
        'assignNamespace',
    ])
    expect(decide).toHaveBeenCalledWith(decision, actor, expect.any(Function))
    access
        .mockResolvedValueOnce({ userId: actor })
        .mockResolvedValueOnce({ userId: 'changed' })
    await expect(call(api.reviewSubmissionHandler, decision)).rejects.toThrow(
        'submissionConflict',
    )
})

test('requires a reviewer and a same-origin request to pause an app', async () => {
    const data = { appId: submission.appId, paused: true }
    await expect(
        call(api.getAppAutoUpdateStatusHandler, { appId: data.appId }),
    ).resolves.toEqual({
        paused: false,
    })
    expect(autoUpdateStatus).toHaveBeenCalledWith(data.appId)

    await expect(
        call(api.setAppAutoUpdatesPausedHandler, data),
    ).resolves.toEqual({ paused: true })
    expect(setAutoUpdates).toHaveBeenCalledWith(data, actor)
    expect(rateLimit).toHaveBeenCalledWith(
        expect.objectContaining({
            scope: 'marketplace-auto-updates',
            identifiers: [actor],
        }),
    )
    expect(access.mock.calls.map(([action]) => action)).toEqual([
        'review',
        'review',
    ])

    access.mockRejectedValueOnce(new Error('forbidden'))
    await expect(
        call(api.setAppAutoUpdatesPausedHandler, data),
    ).rejects.toThrow('forbidden')
    request.mockReturnValue(
        new Request(origin, {
            method: 'POST',
            headers: {
                origin: 'https://another.example.test',
                'sec-fetch-site': 'cross-site',
            },
        }),
    )
    await expect(
        call(api.setAppAutoUpdatesPausedHandler, data),
    ).rejects.toThrow()
    expect(setAutoUpdates).toHaveBeenCalledTimes(1)
})
