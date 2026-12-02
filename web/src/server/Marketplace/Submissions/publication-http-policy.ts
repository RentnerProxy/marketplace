import { marketplaceRobotsDirectives } from '@/config/seo.config.ts'
import {
    catalogPublicationPath,
    catalogPublicationRefusalStatus,
} from '@/lib/Marketplace/catalogPublication.ts'
import { releaseNotificationPath } from '@/lib/Marketplace/releaseNotification.ts'

export const catalogPublicationMaxRequestBytes = 256 * 1024
export const releaseNotificationMaxRequestBytes = 1024

export function getMarketplaceAutomationPostBodyLimit(
    method: string,
    pathname: string,
) {
    if (method !== 'POST') return undefined
    if (pathname === catalogPublicationPath)
        return catalogPublicationMaxRequestBytes
    if (pathname === releaseNotificationPath)
        return releaseNotificationMaxRequestBytes
    return undefined
}

export function marketplaceAutomationRefusal() {
    return Response.json(
        { error: 'requestDenied' },
        {
            status: catalogPublicationRefusalStatus,
            headers: {
                'cache-control': 'no-store',
                'x-robots-tag': marketplaceRobotsDirectives.private,
            },
        },
    )
}

export function releaseNotificationUnavailable(retryAfter = '3') {
    return Response.json(
        { error: 'requestUnavailable' },
        {
            status: 503,
            headers: {
                'cache-control': 'no-store',
                'retry-after': retryAfter,
                'x-robots-tag': marketplaceRobotsDirectives.private,
            },
        },
    )
}
