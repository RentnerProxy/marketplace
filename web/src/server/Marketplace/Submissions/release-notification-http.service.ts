import { marketplaceRobotsDirectives } from '@/config/seo.config.ts'
import {
    releaseNotificationPath,
    releaseNotificationRequest,
} from '@/lib/Marketplace/releaseNotification.ts'
import { logWarn } from '@/server/Logging/logger.ts'
import {
    enforceRateLimit,
    RateLimitError,
} from '@/server/RateLimit/rateLimit.service.ts'
import { readBoundedJsonRequest } from '@/server/Request/boundedJson.service.ts'
import {
    SameOriginRequestError,
    assertSameOriginRequest,
} from '@/server/Request/sameOrigin.service.ts'
import { GitHubActionsOidcAuthenticationError } from './github-actions-oidc.service.ts'
import {
    marketplaceAutomationRefusal,
    releaseNotificationMaxRequestBytes,
    releaseNotificationUnavailable,
} from './publication-http-policy.ts'
import { authenticateReleaseNotificationService } from './release-notification-auth.service.ts'
import { acceptReleaseNotificationService } from './release-notification.service.ts'

const windowMs = 15 * 60_000

export async function handleReleaseNotificationRequest({
    request,
}: {
    request: Request
}) {
    try {
        if (
            request.method !== 'POST' ||
            new URL(request.url).pathname !== releaseNotificationPath
        )
            return marketplaceAutomationRefusal()

        if (
            request.headers.has('origin') ||
            request.headers.has('sec-fetch-site')
        )
            assertSameOriginRequest(request)

        await enforceRateLimit({
            scope: 'marketplace-release-events-source',
            limit: 120,
            windowMs,
        })
        await enforceRateLimit({
            scope: 'marketplace-release-events-ingress',
            limit: 1_200,
            windowMs,
            includeClientIp: false,
        })
        const parsed = releaseNotificationRequest.safeParse(
            await readBoundedJsonRequest(
                request,
                releaseNotificationMaxRequestBytes,
            ),
        )
        if (!parsed.success) return marketplaceAutomationRefusal()

        const identity = await authenticateReleaseNotificationService(request)
        await enforceRateLimit({
            scope: 'marketplace-release-events-repository',
            limit: 30,
            windowMs,
            identifiers: [identity.repositoryId],
            includeClientIp: false,
        })
        if (
            !(await acceptReleaseNotificationService({
                ...parsed.data,
                ...identity,
            }))
        )
            return marketplaceAutomationRefusal()

        return Response.json(
            { accepted: true },
            {
                status: 202,
                headers: {
                    'cache-control': 'no-store',
                    'x-robots-tag': marketplaceRobotsDirectives.private,
                },
            },
        )
    } catch (error) {
        if (
            error instanceof GitHubActionsOidcAuthenticationError ||
            error instanceof RateLimitError ||
            error instanceof SameOriginRequestError
        )
            return marketplaceAutomationRefusal()
        logWarn('marketplace.release_events.unavailable')
        return releaseNotificationUnavailable()
    }
}
