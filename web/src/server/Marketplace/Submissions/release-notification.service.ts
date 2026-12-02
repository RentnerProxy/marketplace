import { and, eq, isNull, lte, sql } from 'drizzle-orm'
import {
    CANDIDATE_PIPELINE as pipeline,
    MARKETPLACE_AUTO_UPDATES as updates,
} from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    marketplaceAppAutoUpdates as settings,
    marketplaceReleaseDeliveries as deliveries,
    marketplaceReleaseNotifications as notifications,
    marketplaceRepositoryClaims as claims,
    marketplaceSubmissions as submissions,
} from '@/db/schema.ts'
import { currentPublishedClaims } from './auto-update-settings.service.ts'
import { candidateInstallationGitHubToken } from './github-credentials.service.ts'
import {
    isReleaseSourceUnavailable,
    pinPublishedReleaseById,
} from './github-release.service.ts'
import { GitHubRequestError } from './github.service.ts'
import {
    RepositoryOwnershipError,
    verifyRepositoryClaim,
} from './ownership.service.ts'
import { admitAutomaticCandidateService } from './submit.service.ts'

export async function acceptReleaseNotificationService(input: {
    registrationId: string
    releaseId: string
    repositoryId: string
    repositoryOwnerId: string
}) {
    const { registrationId, releaseId, repositoryId, repositoryOwnerId } = input
    return db.transaction(async (tx) => {
        const current = currentPublishedClaims(tx)
        const [active] = await tx
            .select({ claimId: claims.id })
            .from(claims)
            .innerJoin(current, eq(current.claimId, claims.id))
            .where(
                and(
                    eq(claims.id, registrationId),
                    eq(claims.repositoryId, repositoryId),
                    eq(claims.ownerId, repositoryOwnerId),
                ),
            )
            .limit(1)
        if (!active) return false

        await tx
            .insert(notifications)
            .values({ repositoryId, releaseId })
            .onConflictDoNothing()
        // Current claims for different apps can overlap while a repository is re-registered.
        await tx
            .insert(deliveries)
            .values({ repositoryId, releaseId, claimId: active.claimId })
            .onConflictDoUpdate({
                target: [
                    deliveries.repositoryId,
                    deliveries.releaseId,
                    deliveries.claimId,
                ],
                set: {
                    discarded: false,
                    nextAttemptAt: sql`now()`,
                    visibilityMisses: 0,
                },
                // A draft or prerelease can later be published under the same ID.
                setWhere: eq(deliveries.discarded, true),
            })
        return true
    })
}

async function leaseNextReleaseDelivery() {
    return db.transaction(async (tx) => {
        const [due] = await tx
            .select()
            .from(deliveries)
            .where(lte(deliveries.nextAttemptAt, sql`now()`))
            .orderBy(
                deliveries.nextAttemptAt,
                deliveries.repositoryId,
                deliveries.releaseId,
                deliveries.claimId,
            )
            .limit(1)
            .for('update', { skipLocked: true })
        if (!due) return undefined

        const nextAttemptAt = new Date(Date.now() + pipeline.leaseMs)
        await tx
            .update(deliveries)
            .set({ nextAttemptAt })
            .where(
                and(
                    eq(deliveries.repositoryId, due.repositoryId),
                    eq(deliveries.releaseId, due.releaseId),
                    eq(deliveries.claimId, due.claimId),
                ),
            )
        return { ...due, nextAttemptAt }
    })
}

export async function processNextReleaseNotificationService(
    signal: AbortSignal,
) {
    if (signal.aborted) return
    const delivery = await leaseNextReleaseDelivery()
    if (!delivery || signal.aborted) return
    const leased = and(
        eq(deliveries.repositoryId, delivery.repositoryId),
        eq(deliveries.releaseId, delivery.releaseId),
        eq(deliveries.claimId, delivery.claimId),
        eq(deliveries.nextAttemptAt, delivery.nextAttemptAt),
    )
    const discard = () =>
        db
            .update(deliveries)
            .set({ discarded: true, nextAttemptAt: null })
            .where(leased)

    try {
        const [claim] = await db
            .select()
            .from(claims)
            .where(
                and(
                    eq(claims.id, delivery.claimId),
                    eq(claims.repositoryId, delivery.repositoryId),
                ),
            )
        const current = currentPublishedClaims()
        const apps = await db
            .select({ baseline: submissions, paused: settings.paused })
            .from(current)
            .innerJoin(submissions, eq(submissions.id, current.submissionId))
            .leftJoin(settings, eq(settings.appId, current.appId))
            .where(eq(current.claimId, delivery.claimId))
        if (!claim || !apps.length) {
            await discard()
            return
        }
        if (apps.every(({ paused }) => paused)) return

        const token = await candidateInstallationGitHubToken()
        if (!token || signal.aborted) return
        await verifyRepositoryClaim(claim, undefined, token)
        if (signal.aborted) return
        const pinned = await pinPublishedReleaseById(
            claim.repository,
            delivery.releaseId,
            token,
        )
        if (!pinned) {
            await discard()
            return
        }

        let deferred = false
        for (const { baseline } of apps) {
            if (signal.aborted) return
            try {
                // oxlint-disable-next-line no-await-in-loop -- Each app admission takes its own transaction and lock.
                const result = await admitAutomaticCandidateService(
                    baseline,
                    claim,
                    pinned.version,
                    pinned.release,
                )
                if (result === 'deferred') deferred = true
            } catch (error) {
                // A namespace assignment may have changed for just this app.
                if (!(error instanceof RepositoryOwnershipError)) throw error
            }
        }
        if (signal.aborted) return
        if (deferred) {
            if (delivery.visibilityMisses) {
                await db
                    .update(deliveries)
                    .set({ visibilityMisses: 0 })
                    .where(leased)
            }
            return
        }

        await db.transaction(async (tx) => {
            const [settled] = await tx
                .update(deliveries)
                .set({ nextAttemptAt: null, visibilityMisses: 0 })
                .where(leased)
                .returning({ claimId: deliveries.claimId })
            if (!settled) return
            await tx
                .update(claims)
                .set({ releaseNotificationsEnabledAt: new Date() })
                .where(
                    and(
                        eq(claims.id, settled.claimId),
                        isNull(claims.releaseNotificationsEnabledAt),
                    ),
                )
        })
    } catch (error) {
        const source =
            error instanceof RepositoryOwnershipError ? error.cause : error
        if (isReleaseSourceUnavailable(source)) {
            // The release and its tag can become visible in separate GitHub reads.
            const visibilityMisses = delivery.visibilityMisses + 1
            if (visibilityMisses >= updates.releaseVisibilityAttempts) {
                await discard()
                return
            }
            const delay = Math.min(
                pipeline.leaseMs * 2 ** (visibilityMisses - 1),
                updates.releasePollMs,
            )
            await db
                .update(deliveries)
                .set({
                    visibilityMisses,
                    nextAttemptAt: new Date(Date.now() + delay),
                })
                .where(leased)
            return
        }
        if (error instanceof RepositoryOwnershipError) {
            await discard()
            return
        }
        if (
            error instanceof GitHubRequestError &&
            error.retryAt &&
            error.retryAt > delivery.nextAttemptAt
        ) {
            await db
                .update(deliveries)
                .set({ nextAttemptAt: error.retryAt })
                .where(leased)
        }
        throw error
    }
}
