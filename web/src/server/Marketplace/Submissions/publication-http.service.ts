import { logWarn } from '@/server/Logging/logger.ts'
import {
    enforceRateLimit,
    RateLimitError,
} from '@/server/RateLimit/rateLimit.service.ts'
import { catalogPublicationRequest } from '@/lib/Marketplace/catalogPublication.ts'
import { catalogWithdrawalCapabilityHeader } from '@/lib/Marketplace/catalogWithdrawal.ts'
import { readBoundedJsonRequest } from '@/server/Request/boundedJson.service.ts'
import { ContractError } from '@rentnerproxy/app-contracts'
import {
    confirmAppWithdrawalService,
    listPendingAppWithdrawalsService,
} from './app-withdrawal.service.ts'
import { InvalidCandidateError } from './candidate-run.service.ts'
import { RepositoryOwnershipError } from './ownership.service.ts'
import {
    authenticateCatalogPublisherService,
    PublisherAuthenticationError,
} from './publisher-auth.service.ts'
import { consumeCatalogPublisherTokenService } from './publisher-replay.service.ts'
import {
    catalogPublicationMaxRequestBytes,
    marketplaceAutomationRefusal,
} from './publication-http-policy.ts'
import {
    authorizeDraftCleanupService,
    authorizePublicationAttemptService,
    confirmCatalogRevocationService,
    deferCatalogPublicationWorkService,
    getCatalogPublicationWorkService,
    listCatalogPublicationWorkService,
    reconcileCatalogPublisherService,
} from './publication.service.ts'
import { SubmissionConflictError } from './submission-store.service.ts'

const rateLimit = { limit: 300, windowMs: 15 * 60_000 }

function privateResponse(value: unknown) {
    return Response.json(value, {
        headers: { 'cache-control': 'no-store' },
    })
}

export async function handleCatalogPublicationRequest({
    request,
}: {
    request: Request
}) {
    try {
        await enforceRateLimit({
            ...rateLimit,
            scope: 'marketplace-catalog-publication-source',
        })
        await enforceRateLimit({
            ...rateLimit,
            limit: 1_200,
            scope: 'marketplace-catalog-publication-ingress',
            includeClientIp: false,
        })
        const parsed = catalogPublicationRequest.safeParse(
            await readBoundedJsonRequest(
                request,
                catalogPublicationMaxRequestBytes,
            ),
        )
        if (!parsed.success) return marketplaceAutomationRefusal()
        const { run, jti, issued, expires } =
            await authenticateCatalogPublisherService(request)
        if (!(await consumeCatalogPublisherTokenService(jti, issued, expires)))
            return marketplaceAutomationRefusal()
        await enforceRateLimit({
            ...rateLimit,
            scope: 'marketplace-catalog-publication',
            identifiers: [run.repositoryId],
            includeClientIp: false,
        })
        const input = parsed.data
        const includeAppWithdrawals =
            request.headers.get(catalogWithdrawalCapabilityHeader) === '1'
        if (input.operation === 'queue') {
            if (!includeAppWithdrawals)
                return privateResponse({
                    items: await listCatalogPublicationWorkService(false),
                })
            const [items, withdrawals] = await Promise.all([
                listCatalogPublicationWorkService(),
                listPendingAppWithdrawalsService(),
            ])
            return privateResponse({
                items,
                ...(withdrawals.length && { withdrawals }),
            })
        }
        if (input.operation === 'confirmWithdrawal')
            return privateResponse(await confirmAppWithdrawalService(input))
        const identity = {
            submissionId: input.submissionId,
            approvalRevision: input.approvalRevision,
        }
        switch (input.operation) {
            case 'defer':
                return privateResponse({
                    status: await deferCatalogPublicationWorkService(
                        input,
                        run,
                    ),
                })
            case 'authorizeDraftCleanup':
                return privateResponse({
                    status: await authorizeDraftCleanupService(input),
                })
            case 'get': {
                const work = await getCatalogPublicationWorkService(identity)
                if (work.stoppedByAppWithdrawal && !includeAppWithdrawals)
                    return marketplaceAutomationRefusal()
                return privateResponse(work)
            }
            case 'authorize':
                return privateResponse(
                    await authorizePublicationAttemptService({
                        ...identity,
                        run,
                        previousRun: input.previousRun,
                        automaticRightsVerified: input.automaticRightsVerified,
                    }),
                )
            case 'published':
                return privateResponse({
                    status: await reconcileCatalogPublisherService(
                        identity,
                        run,
                        input,
                    ),
                })
            case 'neverPromoted':
                return privateResponse({
                    status: await reconcileCatalogPublisherService(
                        identity,
                        run,
                        { neverPromoted: true, previousRun: input.previousRun },
                    ),
                })
            default:
                return privateResponse({
                    status: await confirmCatalogRevocationService(
                        identity,
                        input.catalogRevision,
                        input.revocation,
                        input.previousRun,
                    ),
                })
        }
    } catch (error) {
        if (
            !(error instanceof PublisherAuthenticationError) &&
            !(error instanceof RateLimitError) &&
            !(error instanceof SubmissionConflictError) &&
            !(error instanceof InvalidCandidateError) &&
            !(error instanceof RepositoryOwnershipError) &&
            !(error instanceof ContractError)
        )
            logWarn('marketplace.catalog.publisher_unavailable')
        return marketplaceAutomationRefusal()
    }
}
