import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { RATE_LIMITS } from '@/config/security.config.ts'
import { requireMarketplaceAccountAccessService } from '@/server/Marketplace/account-access.service.ts'
import { requestAppWithdrawalService } from '@/server/Marketplace/Submissions/app-withdrawal.service.ts'
import {
    getAppAutoUpdateStatusService,
    setAppAutoUpdatesPausedService,
} from '@/server/Marketplace/Submissions/auto-update-settings.service.ts'
import {
    decideCandidateService,
    stopSubmissionService,
} from '@/server/Marketplace/Submissions/decision.service.ts'
import {
    getFirstReleaseChoicesService,
    getFirstReleasePreviewService,
    submitFirstReleaseService,
} from '@/server/Marketplace/Submissions/first-release-submission.service.ts'
import {
    changeOfficialAppService,
    listOfficialAppsService,
} from '@/server/Marketplace/Submissions/namespace.service.ts'
import {
    createRepositoryClaimService,
    listRepositoryClaimsService,
} from '@/server/Marketplace/Submissions/submit.service.ts'
import { submissionDetailService } from '@/server/Marketplace/Submissions/submission-detail.service.ts'
import { listSubmissionsService } from '@/server/Marketplace/Submissions/submission-store.service.ts'
import { enforceRateLimit } from '@/server/RateLimit/rateLimit.service.ts'
import { assertSameOriginRequest } from '@/server/Request/sameOrigin.service.ts'
import {
    appAutoUpdateInput,
    appWithdrawalInput,
    claimInput,
    decisionInput,
    detailInput,
    firstReleaseChoicesInput,
    firstReleaseSourceInput,
    firstReleaseSubmissionInput,
    listInput,
    officialAppInput,
    setAppAutoUpdatesInput,
    stopInput,
} from './validation.ts'

async function mutationAccess(
    action: 'submit' | 'review' | 'assignNamespace',
    scope: string,
) {
    assertSameOriginRequest(getRequest())
    const actor = await requireMarketplaceAccountAccessService(action)
    await limitSubmissionRequest(scope, actor.userId)
    return actor.userId
}

async function limitSubmissionRequest(scope: string, userId: string) {
    await enforceRateLimit({
        ...(scope === 'submit'
            ? RATE_LIMITS.marketplaceSubmission
            : RATE_LIMITS.marketplaceMutation),
        scope: 'marketplace-' + scope,
        identifiers: [userId],
        includeClientIp: false,
    })
}

export const getRepositoryClaimsHandler = createServerFn({
    method: 'GET',
}).handler(async () => {
    const { userId } = await requireMarketplaceAccountAccessService('submit')
    return listRepositoryClaimsService(userId)
})

export const requestRepositoryClaimHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => claimInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('submit', 'claim')
        return createRepositoryClaimService(data.repository, actor)
    })

export const getFirstReleaseChoicesHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => firstReleaseChoicesInput.parse(value))
    .handler(async ({ data }) => {
        const { userId } =
            await requireMarketplaceAccountAccessService('submit')
        await limitSubmissionRequest('first-release-options', userId)
        return getFirstReleaseChoicesService(data.claimId, userId)
    })

export const getFirstReleaseSourceHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => firstReleaseSourceInput.parse(value))
    .handler(async ({ data }) => {
        const { userId } =
            await requireMarketplaceAccountAccessService('submit')
        await limitSubmissionRequest('first-release-source', userId)
        return getFirstReleasePreviewService(data, userId)
    })

export const createSubmissionHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => firstReleaseSubmissionInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('submit', 'submit')
        return submitFirstReleaseService(data, actor)
    })

export const getDeveloperSubmissionsHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => listInput.parse(value))
    .handler(async ({ data }) => {
        const { userId } =
            await requireMarketplaceAccountAccessService('submit')
        return listSubmissionsService(data.page, userId)
    })

export const getDeveloperSubmissionHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => detailInput.parse(value))
    .handler(async ({ data }) => {
        const { userId } =
            await requireMarketplaceAccountAccessService('submit')
        return submissionDetailService(data.id, userId)
    })

export const withdrawSubmissionHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => stopInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('submit', 'withdraw')
        return stopSubmissionService(data, actor, 'withdrawn')
    })

export const requestAppWithdrawalHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => appWithdrawalInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('submit', 'app-withdrawal')
        return requestAppWithdrawalService(data.appId, actor)
    })

export const getReviewSubmissionsHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => listInput.parse(value))
    .handler(async ({ data }) => {
        await requireMarketplaceAccountAccessService('review')
        return listSubmissionsService(data.page)
    })

export const getReviewSubmissionHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => detailInput.parse(value))
    .handler(async ({ data }) => {
        await requireMarketplaceAccountAccessService('review')
        return submissionDetailService(data.id)
    })

export const reviewSubmissionHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => decisionInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('review', 'review')
        return decideCandidateService(data, actor, async () => {
            const current =
                await requireMarketplaceAccountAccessService('review')
            if (current.userId !== actor) throw new Error('submissionConflict')
        })
    })

export const revokeSubmissionHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => stopInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('review', 'revoke')
        return stopSubmissionService(data, actor, 'revoked')
    })

export const getAppAutoUpdateStatusHandler = createServerFn({ method: 'GET' })
    .validator((value: unknown) => appAutoUpdateInput.parse(value))
    .handler(async ({ data }) => {
        await requireMarketplaceAccountAccessService('review')
        return getAppAutoUpdateStatusService(data.appId)
    })

export const setAppAutoUpdatesPausedHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => setAppAutoUpdatesInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('review', 'auto-updates')
        return setAppAutoUpdatesPausedService(data, actor)
    })

export const getOfficialAppsHandler = createServerFn({ method: 'GET' }).handler(
    async () => {
        await requireMarketplaceAccountAccessService('assignNamespace')
        return listOfficialAppsService()
    },
)

export const setOfficialAppHandler = createServerFn({ method: 'POST' })
    .validator((value: unknown) => officialAppInput.parse(value))
    .handler(async ({ data }) => {
        const actor = await mutationAccess('assignNamespace', 'namespace')
        return changeOfficialAppService(data, actor)
    })
