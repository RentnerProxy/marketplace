import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@/db'
import {
    marketplaceAppWithdrawals as withdrawals,
    marketplaceSubmissions as submissions,
} from '@/db/schema.ts'
import {
    catalogWithdrawalQueueLimit,
    type CatalogWithdrawalRequest,
} from '@/lib/Marketplace/catalogWithdrawal.ts'
import { requireMarketplaceSubmissionMutationService } from '../account-access.service.ts'
import {
    currentPublishedSubmission,
    lockAppAutoUpdates,
} from './auto-update-settings.service.ts'
import { assertCurrentNamespace } from './namespace.service.ts'
import { verifyRepositoryClaim } from './ownership.service.ts'
import {
    auditedSubmissionWrite,
    readAppWithdrawal,
    readClaim,
    stopSubmission,
    SubmissionConflictError,
    submissionEvent,
    withdrawableSubmissionStatuses,
} from './submission-store.service.ts'

export async function requestAppWithdrawalService(
    appId: string,
    actor: string,
): Promise<{ status: 'pending' | 'withdrawn' }> {
    const existing = await readAppWithdrawal(appId)
    const claimId =
        existing?.claimId ?? (await currentPublishedSubmission(appId))?.claimId
    if (!claimId) throw new SubmissionConflictError()
    const claim = await readClaim(claimId, actor)
    if (!existing) await verifyRepositoryClaim(claim)

    return auditedSubmissionWrite(actor, async (tx) => {
        await requireMarketplaceSubmissionMutationService(tx, actor)
        await lockAppAutoUpdates(tx, appId)
        const withdrawal = await readAppWithdrawal(appId, tx)
        if (withdrawal) {
            if (withdrawal.claimId !== claim.id)
                throw new SubmissionConflictError()
            return {
                result: {
                    status:
                        withdrawal.catalogRevision === null
                            ? ('pending' as const)
                            : ('withdrawn' as const),
                },
            }
        }

        const current = await currentPublishedSubmission(appId, tx)
        if (
            !current ||
            current.claimId !== claim.id ||
            current.submitterId !== actor
        )
            throw new SubmissionConflictError()
        await assertCurrentNamespace(
            appId,
            claim,
            current.namespaceRevision,
            tx,
        )

        const requestedAt = new Date()
        const [recorded] = await tx
            .insert(withdrawals)
            .values({ appId, claimId: claim.id, requestedAt })
            .onConflictDoNothing()
            .returning({ appId: withdrawals.appId })
        if (!recorded) throw new SubmissionConflictError()

        const candidates = await tx
            .select()
            .from(submissions)
            .where(
                and(
                    eq(submissions.appId, appId),
                    inArray(submissions.status, withdrawableSubmissionStatuses),
                ),
            )
            .for('update')
        for (const candidate of candidates) {
            // oxlint-disable-next-line no-await-in-loop -- Keep each transition in this app's withdrawal transaction.
            await stopSubmission(tx, candidate, {
                ...submissionEvent(candidate.revision + 1, 'withdrawn', actor),
                at: requestedAt.toISOString(),
                appWithdrawal: true,
            })
        }
        return {
            result: { status: 'pending' },
            audit: {
                action: 'marketplace.app.withdrawal_requested',
                newValues: {
                    appId,
                    claimId: claim.id,
                    requestedAt: requestedAt.toISOString(),
                    stoppedSubmissions: candidates.length,
                },
            },
        }
    })
}

export async function listPendingAppWithdrawalsService(): Promise<
    CatalogWithdrawalRequest[]
> {
    const pending = await db
        .select({
            appId: withdrawals.appId,
            requestedAt: withdrawals.requestedAt,
        })
        .from(withdrawals)
        .where(isNull(withdrawals.catalogRevision))
        .orderBy(withdrawals.requestedAt, withdrawals.appId)
        .limit(catalogWithdrawalQueueLimit)
    return pending.map(({ appId, requestedAt }) => ({
        appId,
        requestedAt: requestedAt.toISOString(),
    }))
}

export async function confirmAppWithdrawalService({
    appId,
    requestedAt,
    catalogRevision,
}: CatalogWithdrawalRequest & { catalogRevision: number }): Promise<{
    status: 'withdrawn'
}> {
    return auditedSubmissionWrite(null, async (tx) => {
        await lockAppAutoUpdates(tx, appId)
        const current = await readAppWithdrawal(appId, tx)
        if (!current || current.requestedAt.toISOString() !== requestedAt)
            throw new SubmissionConflictError()

        const result = { status: 'withdrawn' as const }
        if (current.catalogRevision !== null) {
            if (catalogRevision < current.catalogRevision)
                throw new SubmissionConflictError()
            return { result }
        }
        const [confirmed] = await tx
            .update(withdrawals)
            .set({ catalogRevision })
            .where(
                and(
                    eq(withdrawals.appId, appId),
                    eq(withdrawals.requestedAt, current.requestedAt),
                    isNull(withdrawals.catalogRevision),
                ),
            )
            .returning({ appId: withdrawals.appId })
        if (!confirmed) throw new SubmissionConflictError()
        return {
            result,
            audit: {
                action: 'marketplace.app.withdrawal_confirmed',
                newValues: { appId, requestedAt, catalogRevision },
            },
        }
    })
}
