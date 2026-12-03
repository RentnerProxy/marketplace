import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    marketplaceRepositoryClaims as claims,
    marketplaceSubmissions as submissions,
} from '@/db/schema.ts'
import type { firstReleaseSubmissionInput } from '@/features/Marketplace/validation.ts'
import type {
    AutomaticRelease,
    SubmissionInput,
} from '@/lib/Marketplace/Types/submission.types.ts'
import type { DatabaseTransaction } from '@/lib/Database/Types/database.types.ts'
import { maintainerWithdrawalVersion } from '@/lib/Marketplace/catalogWithdrawal.ts'
import { requireMarketplaceSubmissionMutationService } from '../account-access.service.ts'
import {
    appAutoUpdatesPaused,
    currentPublishedSubmission,
    lockAppAutoUpdates,
} from './auto-update-settings.service.ts'
import { candidateBuildsConfigured } from './github-credentials.service.ts'
import {
    assignOfficialAppForFirstSubmission,
    namespaceRevision,
} from './namespace.service.ts'
import {
    candidateNamespace,
    readPublicRepository,
    repositoryChallenge,
    verifyRepositoryClaim,
} from './ownership.service.ts'
import {
    auditedSubmissionWrite,
    readAppWithdrawal,
    readClaim,
    submissionAudit,
    SubmissionConflictError,
    submissionEvent,
    type Submission,
    withdrawableSubmissionStatuses,
} from './submission-store.service.ts'

function describeClaim(claim: typeof claims.$inferSelect) {
    return {
        id: claim.id,
        repository: claim.repository,
        namespace: candidateNamespace(claim.ownerId, claim.repositoryId),
        challenge: repositoryChallenge(claim.id),
        path: pipeline.proofPath,
        official: claim.ownerId === pipeline.officialOwnerId,
    }
}

export async function listRepositoryClaimsService(actor: string) {
    const result = await db
        .select()
        .from(claims)
        .where(eq(claims.submitterId, actor))
        .orderBy(desc(claims.createdAt))
        .limit(100)
    return {
        claims: result.map(describeClaim),
        buildsEnabled: candidateBuildsConfigured(),
    }
}

export async function createRepositoryClaimService(
    repository: string,
    actor: string,
) {
    const resolved = await readPublicRepository(repository)
    const result = await auditedSubmissionWrite(actor, async (tx) => {
        await requireMarketplaceSubmissionMutationService(tx, actor)
        const [created] = await tx
            .insert(claims)
            .values({ id: randomUUID(), submitterId: actor, ...resolved })
            .onConflictDoNothing()
            .returning()
        if (created) {
            return {
                result: created,
                audit: {
                    action: 'marketplace.repository.claim_requested',
                    newValues: {
                        repositoryId: created.repositoryId,
                        claimId: created.id,
                    },
                },
            }
        }
        const [existing] = await tx
            .select()
            .from(claims)
            .where(
                and(
                    eq(claims.submitterId, actor),
                    eq(claims.repositoryId, resolved.repositoryId),
                    eq(claims.ownerId, resolved.ownerId),
                    eq(claims.repository, resolved.repository),
                ),
            )
        if (!existing) throw new SubmissionConflictError()
        return { result: existing }
    })
    return describeClaim(result)
}

export async function submitCandidateService(
    request: SubmissionInput,
    actor: string,
) {
    const existing = await findRequest(request, actor, db)
    if (existing) return existing
    if (
        request.version === maintainerWithdrawalVersion ||
        (await readAppWithdrawal(request.appId))
    )
        throw new SubmissionConflictError()

    if (!candidateBuildsConfigured()) throw new Error('buildsUnavailable')
    const claim = await readClaim(request.claimId, actor)
    await verifyRepositoryClaim(claim, request.commit)

    return writeManualCandidate(request, claim)
}

type FirstReleaseRequest = z.output<typeof firstReleaseSubmissionInput>
type FirstReleaseSelection = Pick<FirstReleaseRequest, 'releaseId' | 'official'>

export function writeFirstReleaseCandidate(
    request: SubmissionInput,
    claim: typeof claims.$inferSelect,
    firstRelease: FirstReleaseSelection,
) {
    return writeManualCandidate(
        { ...request, initialReleaseId: firstRelease.releaseId },
        claim,
        firstRelease,
    )
}

function writeManualCandidate(
    request: SubmissionInput,
    claim: typeof claims.$inferSelect,
    firstRelease?: FirstReleaseSelection,
) {
    const actor = claim.submitterId
    return auditedSubmissionWrite(actor, async (tx) => {
        await requireMarketplaceSubmissionMutationService(tx, actor)
        await lockAppAutoUpdates(tx, request.appId)
        const duplicate = firstRelease
            ? await findFirstReleaseRequest(
                  { ...request, ...firstRelease },
                  actor,
                  tx,
              )
            : await findRequest(request, actor, tx)
        if (duplicate) return { result: duplicate }
        if (
            request.version === maintainerWithdrawalVersion ||
            (await readAppWithdrawal(request.appId, tx))
        )
            throw new SubmissionConflictError()

        if (firstRelease) await assertInitialReleaseAvailable(tx, request.appId)

        const officialAssignment = firstRelease?.official
            ? await assignOfficialAppForFirstSubmission(
                  tx,
                  request.appId,
                  claim,
              )
            : undefined
        const inserted = await insertCandidate(tx, request, claim)
        if (!inserted) throw new SubmissionConflictError()
        if (!officialAssignment) return inserted
        return {
            ...inserted,
            audit: {
                ...inserted.audit,
                newValues: { ...inserted.audit.newValues, officialAssignment },
            },
        }
    })
}

async function assertInitialReleaseAvailable(
    tx: DatabaseTransaction,
    appId: string,
) {
    if (await currentPublishedSubmission(appId, tx))
        throw new Error('initialReleasePublished')
    const [active] = await tx
        .select({ id: submissions.id })
        .from(submissions)
        .where(
            and(
                eq(submissions.appId, appId),
                inArray(submissions.status, withdrawableSubmissionStatuses),
            ),
        )
        .limit(1)
    if (active) throw new Error('initialReleaseInReview')
}

async function findRequest(
    request: SubmissionInput,
    actor: string,
    reader: Pick<typeof db, 'select'>,
) {
    const row = await readSubmittedRequest(request.requestId, actor, reader)
    if (!row) return null
    if (!isDeepStrictEqual(row.request, request))
        throw new SubmissionConflictError()
    return { id: row.id }
}

export async function findFirstReleaseRequest(
    input: FirstReleaseRequest,
    actor: string,
    reader: Pick<typeof db, 'select'> = db,
) {
    const row = await readSubmittedRequest(input.requestId, actor, reader)
    if (!row) return null
    if (
        row.request.claimId !== input.claimId ||
        row.request.commit !== input.commit ||
        row.request.path !== input.path ||
        row.request.initialReleaseId !== input.releaseId ||
        (input.official && row.namespaceRevision === null)
    )
        throw new SubmissionConflictError()
    return { id: row.id }
}

async function readSubmittedRequest(
    requestId: string,
    actor: string,
    reader: Pick<typeof db, 'select'>,
) {
    const [row] = await reader
        .select({
            id: submissions.id,
            request: submissions.request,
            namespaceRevision: submissions.namespaceRevision,
        })
        .from(submissions)
        .where(
            and(
                eq(submissions.id, requestId),
                eq(submissions.submitterId, actor),
            ),
        )
    return row
}

export async function submitAutomaticCandidateService(
    baseline: Submission,
    claim: typeof claims.$inferSelect,
    version: string,
    automaticRelease: AutomaticRelease,
) {
    const result = await admitAutomaticCandidateService(
        baseline,
        claim,
        version,
        automaticRelease,
    )
    return typeof result === 'string' ? null : result
}

type AutomaticAdmission = { id: string } | 'settled' | 'deferred'

export function admitAutomaticCandidateService(
    baseline: Submission,
    claim: typeof claims.$inferSelect,
    version: string,
    automaticRelease: AutomaticRelease,
) {
    return auditedSubmissionWrite<AutomaticAdmission>(null, async (tx) => {
        const { appId } = baseline
        await lockAppAutoUpdates(tx, appId)
        if (
            version === maintainerWithdrawalVersion ||
            (await readAppWithdrawal(appId, tx))
        )
            return { result: 'settled' }
        const current = await currentPublishedSubmission(appId, tx)
        if (
            current?.claimId !== claim.id ||
            Bun.semver.order(version, current.version) <= 0
        )
            return { result: 'settled' }

        const [existing] = await tx
            .select({ id: submissions.id })
            .from(submissions)
            .where(
                and(
                    eq(submissions.appId, appId),
                    or(
                        eq(submissions.version, version),
                        and(
                            eq(submissions.claimId, claim.id),
                            eq(
                                sql<string>`${submissions.automaticRelease}->>'id'`,
                                automaticRelease.id,
                            ),
                        ),
                    ),
                ),
            )
            .limit(1)
        if (existing) return { result: 'settled' }
        if (
            current.id !== baseline.id ||
            (await appAutoUpdatesPaused(appId, tx))
        )
            return { result: 'deferred' }
        const [active] = await tx
            .select({ id: submissions.id })
            .from(submissions)
            .where(
                and(
                    eq(submissions.appId, appId),
                    isNotNull(submissions.automaticRelease),
                    inArray(submissions.status, [
                        'submitted',
                        'validating',
                        'approved',
                        'publishing',
                    ]),
                ),
            )
            .limit(1)
        if (active) return { result: 'deferred' }

        const { initialReleaseId: _initialReleaseId, ...request } =
            current.request
        const inserted = await insertCandidate(
            tx,
            {
                ...request,
                requestId: randomUUID(),
                commit: automaticRelease.commit,
                version,
            },
            claim,
            automaticRelease,
        )
        return inserted ?? { result: 'deferred' }
    })
}

async function insertCandidate(
    tx: DatabaseTransaction,
    request: SubmissionInput,
    claim: typeof claims.$inferSelect,
    automaticRelease?: AutomaticRelease,
) {
    const namespace = await namespaceRevision(request.appId, claim, tx)
    const event = submissionEvent(
        1,
        'submitted',
        automaticRelease ? null : claim.submitterId,
    )
    const [row] = await tx
        .insert(submissions)
        .values({
            id: request.requestId,
            submitterId: claim.submitterId,
            claimId: claim.id,
            namespaceRevision: namespace,
            request,
            appId: request.appId,
            version: request.version,
            status: event.status,
            history: [event],
            revision: event.revision,
            nextCheckAt: new Date(),
            buildKey: randomUUID(),
            automaticRelease,
        })
        .onConflictDoNothing()
        .returning()
    return row && { result: { id: row.id }, audit: submissionAudit(row, event) }
}
