import { marketplaceRobotsDirectives } from '@/config/seo.config.ts'
import {
    catalogPublicationPath,
    catalogPublicationRefusalStatus,
} from '@/lib/Marketplace/catalogPublication.ts'

export const catalogPublicationMaxRequestBytes = 256 * 1024

export function isCatalogPublicationPost(method: string, pathname: string) {
    return method === 'POST' && pathname === catalogPublicationPath
}

export function catalogPublicationRefusal() {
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
