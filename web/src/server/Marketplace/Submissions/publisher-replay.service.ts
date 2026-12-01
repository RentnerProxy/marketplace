import { lte, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { marketplacePublisherReceipts } from '@/db/schema.ts'
import { getBackupStoragePaths } from '@/server/Admin/Backups/backup-directory.service.ts'
import { runCoreCommandService } from '@/server/Core/command.service.ts'
import { publisherClockToleranceSeconds } from './publisher-auth.service.ts'

const publisherReceipt = z
    .object({
        digest: z.string().regex(/^[0-9a-f]{64}$/),
        expiresAt: z.int().positive(),
    })
    .nullable()

export async function consumeCatalogPublisherReceipt(
    digest: string,
    expiresAt: Date,
) {
    const expires = expiresAt.toISOString()
    return db.transaction(async (tx) => {
        await tx
            .delete(marketplacePublisherReceipts)
            .where(
                lte(
                    marketplacePublisherReceipts.expiresAt,
                    sql`statement_timestamp()`,
                ),
            )
        const [accepted] = await tx
            .insert(marketplacePublisherReceipts)
            .select(
                sql`SELECT ${digest}::varchar, ${expires}::timestamptz
                WHERE ${expires}::timestamptz > clock_timestamp()`,
            )
            .onConflictDoNothing()
            .returning({
                // Insertion can wait for a competing transaction to finish.
                valid: sql<boolean>`${marketplacePublisherReceipts.expiresAt} > clock_timestamp()`,
            })
        return accepted?.valid ?? false
    })
}

export async function consumeCatalogPublisherTokenService(
    jti: string,
    issued: number,
    expires: number,
) {
    const receipt = await runCoreCommandService(
        'storage',
        {
            operation: 'publisherReplayReceipt',
            ...getBackupStoragePaths(),
            jti,
            issued,
            expires,
            clockTolerance: publisherClockToleranceSeconds,
        },
        { validateResult: (value) => publisherReceipt.parse(value) },
    )
    return (
        receipt !== null &&
        consumeCatalogPublisherReceipt(
            receipt.digest,
            new Date(receipt.expiresAt * 1000),
        )
    )
}
