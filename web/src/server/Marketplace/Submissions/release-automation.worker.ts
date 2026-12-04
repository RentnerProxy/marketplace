import {
    and,
    eq,
    gt,
    inArray,
    isNull,
    lt,
    lte,
    notExists,
    or,
    sql,
} from 'drizzle-orm'
import {
    CANDIDATE_PIPELINE as pipeline,
    MARKETPLACE_AUTO_UPDATES as updates,
    WITHDRAWAL_DISPATCH_RETRY_MS,
} from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    marketplaceAppWithdrawals as withdrawals,
    marketplaceSubmissions as submissions,
} from '@/db/schema.ts'
import { catalogPublisherWorkflow } from '@/lib/Marketplace/catalogPublication.ts'
import { catalogWithdrawalQueueLimit } from '@/lib/Marketplace/catalogWithdrawal.ts'
import { leaseRegisteredAppForReleasePoll } from './auto-update-settings.service.ts'
import { candidateInstallationGitHubToken } from './github-credentials.service.ts'
import {
    listPublishedReleaseUpdates,
    pinPublishedRelease,
} from './github-release.service.ts'
import {
    candidateApiPath,
    GitHubRequestError,
    githubRequest,
} from './github.service.ts'
import { verifyRepositoryClaim } from './ownership.service.ts'
import { readClaim } from './submission-store.service.ts'
import { submitAutomaticCandidateService } from './submit.service.ts'

export async function pollRegisteredMarketplaceRelease(signal: AbortSignal) {
    const token = await candidateInstallationGitHubToken()
    if (!token || signal.aborted) return
    const baseline = await leaseRegisteredAppForReleasePoll()
    if (!baseline || signal.aborted) return
    const claim = await readClaim(baseline.claimId)
    await verifyRepositoryClaim(claim, undefined, token)
    const releases = await listPublishedReleaseUpdates(
        claim.repository,
        baseline.version,
        token,
    )
    if (!releases.length || signal.aborted) return

    const known = await db
        .select({
            version: submissions.version,
            source: submissions.automaticRelease,
        })
        .from(submissions)
        .where(
            and(
                eq(submissions.appId, baseline.appId),
                or(
                    inArray(
                        submissions.version,
                        releases.map(({ version }) => version),
                    ),
                    and(
                        eq(submissions.claimId, claim.id),
                        inArray(
                            sql<string>`${submissions.automaticRelease}->>'id'`,
                            releases.map(({ id }) => id),
                        ),
                    ),
                ),
            ),
        )
    const versions = new Set(known.map(({ version }) => version))
    const releaseIds = new Set(known.map(({ source }) => source?.id))
    const unseen = releases.filter(
        ({ id, version }) => !releaseIds.has(id) && !versions.has(version),
    )
    if (!unseen.length) return
    const { pinsPerPoll, releasePollMs } = updates
    // Rotate within the bounded release window so stale tags cannot monopolize its pin budget.
    const groups = Math.ceil(unseen.length / pinsPerPoll)
    const offset =
        (Math.floor(Date.now() / releasePollMs) % groups) * pinsPerPoll
    for (const release of unseen.slice(offset, offset + pinsPerPoll)) {
        if (signal.aborted) return
        // oxlint-disable-next-line no-await-in-loop -- Skip stale releases without unbounded GitHub calls.
        const pinned = await pinPublishedRelease(
            claim.repository,
            release,
            token,
        )
        if (!pinned || signal.aborted) continue
        // oxlint-disable-next-line no-await-in-loop -- Admit one candidate per polling lease.
        await submitAutomaticCandidateService(
            baseline,
            claim,
            release.version,
            pinned,
        )
        return
    }
}

export async function dispatchApprovedCatalogPublication(signal: AbortSignal) {
    const token = await candidateInstallationGitHubToken()
    if (!token || signal.aborted) return
    const lease = await db.transaction(async (tx) => {
        const now = new Date()
        const [due] = await tx
            .select({ id: submissions.id, revision: submissions.revision })
            .from(submissions)
            .where(
                and(
                    eq(submissions.status, 'approved'),
                    lte(submissions.publicationDispatchAt, now),
                ),
            )
            .orderBy(submissions.publicationDispatchAt)
            .limit(1)
            .for('update', { skipLocked: true })
        if (!due) return undefined
        const retryAt = new Date(now.getTime() + updates.dispatchRetryMs)
        await tx
            .update(submissions)
            .set({ publicationDispatchAt: retryAt })
            .where(eq(submissions.id, due.id))
        return { ...due, retryAt }
    })
    if (!lease || signal.aborted) return
    const match = and(
        eq(submissions.id, lease.id),
        eq(submissions.revision, lease.revision),
        eq(submissions.publicationDispatchAt, lease.retryAt),
    )
    try {
        await requestCatalogPublication(token)
    } catch (error) {
        if (
            error instanceof GitHubRequestError &&
            error.retryAt &&
            error.retryAt > lease.retryAt
        ) {
            await db
                .update(submissions)
                .set({ publicationDispatchAt: error.retryAt })
                .where(match)
        }
        throw error
    }
    await db
        .update(submissions)
        .set({ publicationDispatchAt: null })
        .where(match)
}

export async function requestCatalogPublication(token: string) {
    const workflow = catalogPublisherWorkflow.split('/').at(-1)
    const response = await githubRequest(
        candidateApiPath(`workflows/${workflow}/dispatches`),
        { token, input: { ref: pipeline.branch } },
    )
    void response.body?.cancel().catch(() => undefined)
    if (!response.ok)
        throw new GitHubRequestError(response.status, response.headers)
}

export async function dispatchPendingAppWithdrawals(signal: AbortSignal) {
    if (signal.aborted) return
    const token = await candidateInstallationGitHubToken()
    if (!token || signal.aborted) return
    const lease = await db.transaction(async (tx) => {
        // A single workflow dispatch covers one publisher batch across workers.
        const [gate] = await tx
            .select({ acquired: sql<boolean>`dispatch_gate.acquired` })
            .from(
                sql`(select pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('marketplace:withdrawal-dispatch')) as acquired) dispatch_gate`,
            )
        if (!gate?.acquired) return undefined
        const now = new Date()
        const batch = await tx
            .select({ appId: withdrawals.appId })
            .from(withdrawals)
            .where(
                and(
                    isNull(withdrawals.catalogRevision),
                    notExists(
                        tx
                            .select({ active: sql`1` })
                            .from(withdrawals)
                            .where(
                                or(
                                    gt(withdrawals.publicationRetryAfter, now),
                                    and(
                                        isNull(withdrawals.catalogRevision),
                                        gt(
                                            withdrawals.publicationDispatchAt,
                                            now,
                                        ),
                                    ),
                                ),
                            ),
                    ),
                ),
            )
            .orderBy(withdrawals.requestedAt, withdrawals.appId)
            .limit(catalogWithdrawalQueueLimit)
            .for('update')
        const [anchor] = batch
        if (!anchor) return undefined
        const appIds = batch.map(({ appId }) => appId)
        const retryAt = new Date(Date.now() + WITHDRAWAL_DISPATCH_RETRY_MS)
        await tx
            .update(withdrawals)
            .set({ publicationDispatchAt: retryAt })
            .where(inArray(withdrawals.appId, appIds))
        return anchor
    })
    if (!lease || signal.aborted) return
    try {
        // GitHub accepting the dispatch does not mean a run inspected the queue.
        // Keep retrying while any withdrawal still needs publisher confirmation.
        await requestCatalogPublication(token)
    } catch (error) {
        if (error instanceof GitHubRequestError && error.retryAt) {
            // A GitHub cooldown applies even if another run confirms the batch.
            await db
                .update(withdrawals)
                .set({ publicationRetryAfter: error.retryAt })
                .where(
                    and(
                        eq(withdrawals.appId, lease.appId),
                        or(
                            isNull(withdrawals.publicationRetryAfter),
                            lt(
                                withdrawals.publicationRetryAfter,
                                error.retryAt,
                            ),
                        ),
                    ),
                )
        }
        throw error
    }
}
