import { z } from 'zod'
import type { Catalog } from '@rentnerproxy/app-contracts'
import {
    appId as appIdSchema,
    timestamp,
} from '@rentnerproxy/app-contracts/schemas'

// Reserved in the v1 revocations array so existing catalog readers still accept the wire format.
export const maintainerWithdrawalVersion = '0.0.0-rentnerproxy-withdrawal.1'
export const catalogWithdrawalQueueLimit = 20
export const catalogWithdrawalCapabilityHeader =
    'x-rentnerproxy-catalog-withdrawals'

export const catalogWithdrawalRequest = z.strictObject({
    appId: appIdSchema,
    requestedAt: timestamp,
})

export type CatalogWithdrawalRequest = z.output<typeof catalogWithdrawalRequest>

export const catalogWithdrawalStatus = z.strictObject({
    status: z.literal('withdrawn'),
})

export function findCatalogAppWithdrawal(catalog: Catalog, app: string) {
    return catalog.revocations.find(
        (entry) =>
            entry.appId === app &&
            entry.version === maintainerWithdrawalVersion &&
            entry.reason === 'withdrawn',
    )
}

export function withCatalogWithdrawal(
    catalog: Catalog,
    { appId, requestedAt }: CatalogWithdrawalRequest,
): Catalog {
    const existing = catalog.revocations.find(
        (entry) =>
            entry.appId === appId &&
            entry.version === maintainerWithdrawalVersion,
    )
    if (existing?.reason === 'withdrawn' && existing.revokedAt === requestedAt)
        return catalog
    if (
        existing ||
        catalog.releases.some(
            (release) =>
                release.appId === appId &&
                release.version === maintainerWithdrawalVersion,
        )
    ) {
        throw new Error('Reserved app withdrawal identity is already in use')
    }
    return {
        ...catalog,
        revision: catalog.revision + 1,
        revocations: [
            ...catalog.revocations,
            {
                appId,
                version: maintainerWithdrawalVersion,
                reason: 'withdrawn',
                revokedAt: requestedAt,
            },
        ],
    }
}
