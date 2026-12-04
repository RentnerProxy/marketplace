import { expect, vi } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
    auditLogs,
    marketplaceAppWithdrawals as withdrawals,
    marketplaceRepositoryClaims as claims,
} from '@/db/schema.ts'
import { catalogWithdrawalQueueLimit } from '@/lib/Marketplace/catalogWithdrawal.ts'
import {
    confirmAppWithdrawalService,
    listPendingAppWithdrawalsService,
} from '@/server/Marketplace/Submissions/app-withdrawal.service.ts'
import * as githubCredentials from '@/server/Marketplace/Submissions/github-credentials.service.ts'
import { dispatchPendingAppWithdrawals } from '@/server/Marketplace/Submissions/release-automation.worker.ts'
import { storedSubmissionJson } from '@/server/Marketplace/Submissions/submission-store.service.ts'
import { fixtureClaim } from './submission.fixture.ts'

function reconcile() {
    return dispatchPendingAppWithdrawals(new AbortController().signal)
}

export async function exerciseWithdrawalDispatch() {
    const claim = fixtureClaim()
    const queued = Array.from(
        { length: catalogWithdrawalQueueLimit + 1 },
        (_, index) => makeWithdrawal(index),
    )
    const fresh = makeWithdrawal(queued.length)
    const later = makeWithdrawal(queued.length + 1)
    const requests = queued.map(({ appId, requestedAt }) => ({
        appId,
        requestedAt: requestedAt.toISOString(),
    }))
    const appIds = [...queued, fresh, later].map(({ appId }) => appId)
    const pending = requests.slice(1)
    function makeWithdrawal(index: number) {
        return {
            appId: 'rentnerproxy.withdrawal-dispatch-' + crypto.randomUUID(),
            claimId: claim.id,
            requestedAt: new Date(index),
        }
    }
    const expireLease = () =>
        db
            .update(withdrawals)
            .set({ publicationDispatchAt: new Date(0) })
            .where(inArray(withdrawals.appId, appIds))
    const readLeases = () =>
        db
            .select({
                appId: withdrawals.appId,
                retryAt: withdrawals.publicationDispatchAt,
            })
            .from(withdrawals)
            .where(inArray(withdrawals.appId, appIds))
            .orderBy(withdrawals.requestedAt, withdrawals.appId)
    const token = vi
        .spyOn(githubCredentials, 'candidateInstallationGitHubToken')
        .mockResolvedValue('fixture-token')
    const originalFetch = fetch
    const dispatch = vi.spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(
            async (input: Parameters<typeof fetch>[0]) => {
                expect(String(input)).toBe(
                    'https://api.github.com/repos/RentnerProxy/marketplace/actions/workflows/app-catalog-publish.yml/dispatches',
                )
                return new Response(null, { status: 204 })
            },
            { preconnect: originalFetch.preconnect },
        ),
    )

    try {
        await reconcile()
        expect(dispatch).not.toHaveBeenCalled()
        await db.insert(claims).values(claim)
        // A withdrawal already pending on upgrade has no dispatch timestamp.
        await db.insert(withdrawals).values(queued)
        await Promise.all([reconcile(), reconcile(), reconcile()])
        expect(dispatch).toHaveBeenCalledTimes(1)
        const leases = await readLeases()
        const leasedAppIds = leases
            .filter(({ retryAt }) => retryAt)
            .map(({ appId }) => appId)
        expect(leasedAppIds).toEqual(
            queued
                .slice(0, catalogWithdrawalQueueLimit)
                .map(({ appId }) => appId),
        )

        // The rest of the publisher batch still needs confirmation.
        await confirmAppWithdrawalService({
            ...requests[0],
            catalogRevision: 10,
        })
        await Promise.all([reconcile(), reconcile()])
        expect(dispatch).toHaveBeenCalledTimes(1)
        expect(await listPendingAppWithdrawalsService()).toEqual(pending)

        // A successor can retry when a run misses the queue or never confirms.
        await expireLease()
        await Promise.all([reconcile(), reconcile()])
        expect(dispatch).toHaveBeenCalledTimes(2)
        expect(await listPendingAppWithdrawalsService()).toEqual(pending)

        await expireLease()
        const retryAfterSeconds = 60
        const retryNotBefore = Date.now() + retryAfterSeconds * 1_000
        dispatch.mockImplementationOnce(
            Object.assign(
                async () => {
                    // A publisher already in flight can confirm the whole batch.
                    await Promise.all(
                        pending.map((request, index) =>
                            confirmAppWithdrawalService({
                                ...request,
                                catalogRevision: 11 + index,
                            }),
                        ),
                    )
                    return new Response(null, {
                        status: 429,
                        headers: { 'retry-after': String(retryAfterSeconds) },
                    })
                },
                { preconnect: originalFetch.preconnect },
            ),
        )
        await expect(reconcile()).rejects.toMatchObject({ status: 429 })
        expect(await listPendingAppWithdrawalsService()).toEqual([])
        const [anchor] = await db
            .select({ retryAfter: withdrawals.publicationRetryAfter })
            .from(withdrawals)
            .where(eq(withdrawals.appId, pending[0].appId))
        expect(anchor.retryAfter?.getTime()).toBeGreaterThanOrEqual(
            retryNotBefore,
        )
        await db.insert(withdrawals).values(fresh)
        await reconcile()
        expect(dispatch).toHaveBeenCalledTimes(3)

        await db
            .update(withdrawals)
            .set({ publicationRetryAfter: new Date(0) })
            .where(eq(withdrawals.appId, pending[0].appId))
        await Promise.all([reconcile(), reconcile()])
        expect(dispatch).toHaveBeenCalledTimes(4)

        // A successful batch releases the next request as soon as it is confirmed.
        await confirmAppWithdrawalService({
            appId: fresh.appId,
            requestedAt: fresh.requestedAt.toISOString(),
            catalogRevision: 11 + pending.length,
        })
        await db.insert(withdrawals).values(later)
        await reconcile()
        expect(dispatch).toHaveBeenCalledTimes(5)
    } finally {
        dispatch.mockRestore()
        token.mockRestore()
        await db
            .delete(auditLogs)
            .where(
                inArray(
                    sql<string>`${storedSubmissionJson(auditLogs.newValues)}->>'appId'`,
                    appIds,
                ),
            )
        await db.delete(withdrawals).where(eq(withdrawals.claimId, claim.id))
        await db.delete(claims).where(eq(claims.id, claim.id))
    }
}
