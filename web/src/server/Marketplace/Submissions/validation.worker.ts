import { setTimeout as delay } from 'node:timers/promises'
import { count, gte, min, sql } from 'drizzle-orm'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { RATE_LIMITS } from '@/config/security.config.ts'
import { db } from '@/db'
import { marketplaceSubmissions as submissions } from '@/db/schema.ts'
import type { DatabaseTransaction } from '@/lib/Database/Types/database.types.ts'
import type {
    SubmissionFailure,
    ValidatedSubmission,
} from '@/lib/Marketplace/Types/submission.types.ts'
import { logWarn } from '@/server/Logging/logger.ts'
import {
    RestoreInProgressError,
    withSharedStorageMutationBarrier,
} from '@/server/Storage/storage-mutation-barrier.service.ts'
import { readCandidateReview } from './candidate-review.service.ts'
import { tryAutomaticApproval } from './auto-update-approval.service.ts'
import { dispatchCandidate, findCandidateRun } from './candidate-run.service.ts'
import {
    checkCurrentCandidate,
    expiresOrRecheck,
    failureOf,
    invalidateSubmission,
} from './decision.service.ts'
import {
    candidateGitHubToken,
    candidateInstallationGitHubConfigured,
    candidateInstallationGitHubToken,
} from './github-credentials.service.ts'
import { GitHubRequestError } from './github.service.ts'
import { assertCurrentNamespace } from './namespace.service.ts'
import { verifyRepositoryClaim } from './ownership.service.ts'
import {
    dispatchApprovedCatalogPublication,
    dispatchPendingAppWithdrawals,
    pollRegisteredMarketplaceRelease,
} from './release-automation.worker.ts'
import { processNextReleaseNotificationService } from './release-notification.service.ts'
import {
    auditedSubmissionWrite,
    changeSubmission,
    leaseCondition,
    leaseDueSubmission,
    readClaim,
    submissionEvent,
    type Submission,
} from './submission-store.service.ts'

async function nextAvailableDispatch(
    tx: DatabaseTransaction,
    requestedAt: Date,
) {
    const { limit, windowMs } = RATE_LIMITS.marketplaceBuildBudget
    // Serialize the capacity check and durable intent across worker replicas.
    const [gate] = await tx
        .select({ acquired: sql<boolean>`dispatch_budget.acquired` })
        .from(
            sql`(select pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('marketplace:candidate-dispatch-budget')) as acquired) dispatch_budget`,
        )
    if (!gate?.acquired)
        return new Date(requestedAt.getTime() + pipeline.pollMs)
    const [budget] = await tx
        .select({ used: count(), oldest: min(submissions.dispatchRequestedAt) })
        .from(submissions)
        .where(
            gte(
                submissions.dispatchRequestedAt,
                new Date(requestedAt.getTime() - windowMs),
            ),
        )
    return budget.used >= limit && budget.oldest
        ? new Date(budget.oldest.getTime() + windowMs + 1)
        : null
}

async function changeLeased(
    row: Submission,
    result:
        | { status: 'failed'; failure: SubmissionFailure }
        | {
              status: 'awaitingReview'
              validation: ValidatedSubmission
              buildRunId: string
          }
        | { status: 'validating'; requestedAt: Date }
        | { status: 'validating'; retryAt: Date },
) {
    return auditedSubmissionWrite(null, async (tx) => {
        const [current] = await tx
            .select()
            .from(submissions)
            .where(leaseCondition(row))
            .for('update')
        if (!current) return { result: null }
        const event = submissionEvent(
            current.revision + 1,
            result.status,
            null,
            undefined,
            result.status === 'failed'
                ? result.failure
                : 'retryAt' in result
                  ? 'dispatchRateLimited'
                  : undefined,
        )
        if ('requestedAt' in result) {
            const next = await nextAvailableDispatch(tx, result.requestedAt)
            if (next) {
                await tx
                    .update(submissions)
                    .set({
                        nextCheckAt: new Date(
                            Math.min(
                                next.getTime(),
                                row.createdAt.getTime() +
                                    pipeline.buildTimeoutMs,
                            ),
                        ),
                    })
                    .where(leaseCondition(row))
                return { result: null }
            }
            return changeSubmission(tx, current, event, {
                dispatchRequestedAt: result.requestedAt,
            })
        }
        if ('retryAt' in result) {
            return changeSubmission(tx, current, event, {
                dispatchRequestedAt: null,
                nextCheckAt: result.retryAt,
            })
        }
        if (result.status === 'awaitingReview') {
            const manifest =
                result.validation.candidate.release.packages[0]?.manifest
            return changeSubmission(tx, current, event, {
                nextCheckAt: expiresOrRecheck({
                    ...current,
                    validation: result.validation,
                }),
                validation: result.validation,
                buildRunId: result.buildRunId,
                ...(current.automaticRelease && manifest
                    ? {
                          request: {
                              ...current.request,
                              display: manifest.display,
                              configSchema: manifest.configSchema,
                          },
                      }
                    : {}),
            })
        }
        return changeSubmission(tx, current, event, { nextCheckAt: null })
    })
}

async function checkAgain(
    row: Submission,
    nextCheckAt: Date,
    buildRunId = row.buildRunId,
) {
    await db
        .update(submissions)
        .set({ nextCheckAt, buildRunId })
        .where(leaseCondition(row))
}

async function processSubmission(row: Submission, signal?: AbortSignal) {
    const recheck = ['awaitingReview', 'approved', 'publishing'].includes(
        row.status,
    )
    if (
        !recheck &&
        Date.now() - row.createdAt.getTime() >= pipeline.buildTimeoutMs
    ) {
        await changeLeased(row, { status: 'failed', failure: 'buildTimedOut' })
        return
    }

    const token = await ((!recheck && row.automaticRelease) ||
    row.automaticApproval
        ? candidateInstallationGitHubToken()
        : candidateGitHubToken())
    if (!token || signal?.aborted) return
    if (recheck) {
        try {
            const claim = await checkCurrentCandidate(row, token)
            if (
                row.status === 'awaitingReview' &&
                row.automaticRelease &&
                candidateInstallationGitHubConfigured() &&
                !row.history.some(({ status }) => status === 'approved') &&
                !signal?.aborted &&
                (await tryAutomaticApproval(row, claim, token))
            )
                return
        } catch (error) {
            if (!failureOf(error)) throw error
            await invalidateSubmission(row, error, row.nextCheckAt)
            return
        }
        await checkAgain(row, expiresOrRecheck(row))
        return
    }
    try {
        const claim = await readClaim(row.claimId)
        if (!row.dispatchRequestedAt) {
            await verifyRepositoryClaim(claim, row.request.commit, token)
            await assertCurrentNamespace(
                row.appId,
                claim,
                row.namespaceRevision,
            )
            if (signal?.aborted) return
            const requestedAt = new Date()
            // Record the intent before contacting GitHub. A crashed process may
            // have sent the request, so a successor only discovers the same run.
            const started = await changeLeased(row, {
                status: 'validating',
                requestedAt,
            })
            if (!started) return
            if (signal?.aborted) {
                await db
                    .update(submissions)
                    .set({ dispatchRequestedAt: null, nextCheckAt: new Date() })
                    .where(leaseCondition(started))
                return
            }
            try {
                const runId = await dispatchCandidate(started, claim, token)
                await checkAgain(
                    started,
                    new Date(Date.now() + pipeline.pollMs),
                    runId,
                )
            } catch (error) {
                if (error instanceof GitHubRequestError && error.retryAt) {
                    await changeLeased(started, {
                        status: 'validating',
                        retryAt: boundedRetryAt(row, error.retryAt),
                    })
                } else if (
                    error instanceof GitHubRequestError &&
                    [400, 401, 403, 404, 422].includes(error.status)
                ) {
                    await changeLeased(started, {
                        status: 'failed',
                        failure: 'dispatchFailed',
                    })
                } else {
                    await checkAgain(
                        started,
                        new Date(Date.now() + pipeline.pollMs),
                    )
                }
            }
            return
        }

        const run = await findCandidateRun(row, token)
        const dispatchAge =
            Date.now() - (row.dispatchRequestedAt?.getTime() ?? 0)
        if (!run && dispatchAge >= pipeline.dispatchTimeoutMs) {
            await changeLeased(row, {
                status: 'failed',
                failure: 'dispatchUnconfirmed',
            })
            return
        }
        if (!run || run.status !== 'completed') {
            await checkAgain(
                row,
                new Date(Date.now() + pipeline.pollMs),
                run?.id,
            )
            return
        }
        if (run.conclusion !== 'success') {
            await changeLeased(row, {
                status: 'failed',
                failure: 'buildFailed',
            })
            return
        }
        await verifyRepositoryClaim(claim, row.request.commit, token)
        await assertCurrentNamespace(row.appId, claim, row.namespaceRevision)
        const validation = await readCandidateReview(row, claim, run, token)
        const review = await changeLeased(row, {
            status: 'awaitingReview',
            validation,
            buildRunId: run.id,
        })
        if (review && !signal?.aborted)
            await tryAutomaticApproval(review, claim, token)
    } catch (error) {
        const failure = failureOf(error)
        if (!failure) throw error
        await changeLeased(row, { status: 'failed', failure })
    }
}

function boundedRetryAt(row: Submission, retryAt: Date) {
    return new Date(
        Math.min(
            retryAt.getTime(),
            row.createdAt.getTime() + pipeline.buildTimeoutMs,
        ),
    )
}

export async function reconcileNextSubmissionService(signal?: AbortSignal) {
    if (signal?.aborted) return
    const row = await leaseDueSubmission()
    if (!row || signal?.aborted) return
    try {
        await processSubmission(row, signal)
    } catch (error) {
        if (!(error instanceof GitHubRequestError) || !error.retryAt)
            throw error
        await checkAgain(
            row,
            row.validation ? error.retryAt : boundedRetryAt(row, error.retryAt),
        )
    }
}

export async function runCandidateValidationWorker(
    signal: AbortSignal,
    isRestoreQuiescenceActive: () => Promise<boolean>,
) {
    await Promise.all([
        run(
            reconcileNextSubmissionService,
            'marketplace.submission.reconcile_unavailable',
        ),
        ...(candidateInstallationGitHubConfigured()
            ? [
                  run(
                      pollRegisteredMarketplaceRelease,
                      'marketplace.release.poll_unavailable',
                  ),
                  run(
                      processNextReleaseNotificationService,
                      'marketplace.release.notification_unavailable',
                  ),
                  run(
                      dispatchApprovedCatalogPublication,
                      'marketplace.publication.dispatch_unavailable',
                  ),
                  run(
                      dispatchPendingAppWithdrawals,
                      'marketplace.withdrawal.dispatch_unavailable',
                  ),
              ]
            : []),
    ])

    async function run(
        operation: (signal: AbortSignal) => Promise<void>,
        warning: string,
    ) {
        while (!signal.aborted) {
            // oxlint-disable-next-line no-await-in-loop
            await reconcileUnlessRestoring(operation, warning)
            try {
                // oxlint-disable-next-line no-await-in-loop
                await delay(pipeline.pollMs, undefined, { signal })
            } catch {
                return
            }
        }
    }

    async function reconcileUnlessRestoring(
        operation: (signal: AbortSignal) => Promise<void>,
        warning: string,
    ) {
        try {
            if (signal.aborted || (await isRestoreQuiescenceActive())) return
            await withSharedStorageMutationBarrier(async () => {
                if (signal.aborted || (await isRestoreQuiescenceActive()))
                    return
                await operation(signal)
            })
        } catch (error) {
            if (!(error instanceof RestoreInProgressError)) {
                logWarn(warning)
            }
        }
    }
}
