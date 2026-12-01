import { logWarn } from '@/server/Logging/logger.ts'
import {
    enforceRateLimit,
    RateLimitError,
} from '@/server/RateLimit/rateLimit.service.ts'
import { catalogPublicationRequest } from '@/lib/Marketplace/catalogPublication.ts'
import { ContractError } from '@rentnerproxy/app-contracts'
import { InvalidCandidateError } from './candidate-run.service.ts'
import { RepositoryOwnershipError } from './ownership.service.ts'
import {
    authenticateCatalogPublisherService,
    PublisherAuthenticationError,
} from './publisher-auth.service.ts'
import { consumeCatalogPublisherTokenService } from './publisher-replay.service.ts'
import {
    catalogPublicationMaxRequestBytes,
    catalogPublicationRefusal,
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
const bodyTimeoutMs = 10_000

async function readPublicationRequest(request: Request): Promise<unknown> {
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
            (!/^\d+$/.test(length) ||
                Number(length) > catalogPublicationMaxRequestBytes))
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
            if (size > catalogPublicationMaxRequestBytes) return undefined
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
            await readPublicationRequest(request),
        )
        if (!parsed.success) return catalogPublicationRefusal()
        const { run, jti, issued, expires } =
            await authenticateCatalogPublisherService(request)
        if (!(await consumeCatalogPublisherTokenService(jti, issued, expires)))
            return catalogPublicationRefusal()
        await enforceRateLimit({
            ...rateLimit,
            scope: 'marketplace-catalog-publication',
            identifiers: [run.repositoryId],
            includeClientIp: false,
        })
        const input = parsed.data
        if (input.operation === 'queue') {
            return privateResponse({
                items: await listCatalogPublicationWorkService(),
            })
        }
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
            case 'get':
                return privateResponse(
                    await getCatalogPublicationWorkService(identity),
                )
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
        return catalogPublicationRefusal()
    }
}
