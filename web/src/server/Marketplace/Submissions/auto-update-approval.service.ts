import { isDeepStrictEqual } from 'node:util'
import { parseApproval } from '@rentnerproxy/app-contracts'
import type { marketplaceRepositoryClaims } from '@/db/schema.ts'
import { runNativeTool } from '@/lib/Core/native-tool.ts'
import type { DatabaseTransaction } from '@/lib/Database/Types/database.types.ts'
import { automaticCatalogApprovalActorId } from '@/lib/Marketplace/catalogPublication.ts'
import {
    appAutoUpdatesPaused,
    currentPublishedSubmission,
    lockAppAutoUpdates,
} from './auto-update-settings.service.ts'
import { expiresOrRecheck } from './decision.service.ts'
import { pinPublishedRelease } from './github-release.service.ts'
import { assertCurrentNamespace } from './namespace.service.ts'
import {
    auditedSubmissionWrite,
    changeSubmission,
    readAppWithdrawal,
    readSubmission,
    submissionEvent,
    type Submission,
} from './submission-store.service.ts'

type Claim = typeof marketplaceRepositoryClaims.$inferSelect

function verifiedBaseline(row: Submission, baseline: Submission | undefined) {
    if (
        !baseline ||
        baseline.claimId !== row.claimId ||
        baseline.appId !== row.appId ||
        !baseline.publication ||
        !baseline.approval ||
        !baseline.validation ||
        Bun.semver.order(row.version, baseline.version) <= 0
    )
        return null
    const { publication, approval, validation } = baseline
    if (
        publication.id !== baseline.id ||
        publication.approvalId !== approval.id ||
        publication.approvalRevision !== approval.revision ||
        !isDeepStrictEqual(approval.candidate, validation.candidate) ||
        !isDeepStrictEqual(publication.release, validation.candidate.release)
    )
        return null
    return {
        basis: {
            baselineId: baseline.id,
            baselineCatalogRevision: publication.catalogRevision,
            baselineCandidateId: validation.candidate.id,
        },
        release: publication.release,
    }
}

export async function isAutomaticReleaseCurrent(
    row: Submission,
    claim: Claim,
    token: string,
) {
    const release = row.automaticRelease
    if (
        !release ||
        row.claimId !== claim.id ||
        release.commit !== row.request.commit
    )
        return false
    const observed = await pinPublishedRelease(claim.repository, release, token)
    return observed?.commit === release.commit
}

export async function isAutomaticApprovalCurrent(
    row: Submission,
    tx: DatabaseTransaction,
) {
    if (
        !row.automaticRelease ||
        row.approval?.actorId !== automaticCatalogApprovalActorId ||
        !row.automaticApproval ||
        (await readAppWithdrawal(row.appId, tx)) ||
        (await appAutoUpdatesPaused(row.appId, tx))
    )
        return false
    const baseline = verifiedBaseline(
        row,
        await currentPublishedSubmission(row.appId, tx),
    )
    return (
        baseline !== null &&
        isDeepStrictEqual(baseline.basis, row.automaticApproval)
    )
}

export async function tryAutomaticApproval(
    row: Submission,
    claim: Claim,
    token: string,
) {
    if (
        row.status !== 'awaitingReview' ||
        !row.automaticRelease ||
        !row.validation ||
        (await readAppWithdrawal(row.appId)) ||
        (await appAutoUpdatesPaused(row.appId))
    )
        return false
    const baseline = verifiedBaseline(
        row,
        await currentPublishedSubmission(row.appId),
    )
    if (!baseline || !(await isAutomaticReleaseCurrent(row, claim, token)))
        return false
    const { candidate } = row.validation
    const allowed = await runNativeTool<unknown>(
        'marketplace-app-pipeline',
        'auto-update-rights',
        {
            previous: baseline.release,
            next: candidate.release,
        },
    )
    if (allowed !== true) return false

    return auditedSubmissionWrite(null, async (tx) => {
        await lockAppAutoUpdates(tx, row.appId)
        const current = await readSubmission(row.id, undefined, tx)
        if (
            current.status !== 'awaitingReview' ||
            current.revision !== row.revision ||
            !isDeepStrictEqual(
                current.automaticRelease,
                row.automaticRelease,
            ) ||
            current.validation?.candidate.id !== candidate.id ||
            (await appAutoUpdatesPaused(row.appId, tx))
        )
            return { result: false }
        const currentBaseline = verifiedBaseline(
            current,
            await currentPublishedSubmission(row.appId, tx),
        )
        if (
            !currentBaseline ||
            !isDeepStrictEqual(currentBaseline.basis, baseline.basis) ||
            [current.validation.bundle, current.validation.evidence].some(
                ({ expiresAt }) => Date.parse(expiresAt) <= Date.now(),
            )
        )
            return { result: false }
        await assertCurrentNamespace(
            current.appId,
            claim,
            current.namespaceRevision,
            tx,
        )
        const event = submissionEvent(current.revision + 1, 'approved', null)
        const approval = parseApproval({
            formatVersion: 1,
            id: current.id,
            revision: event.revision,
            actorId: automaticCatalogApprovalActorId,
            approvedAt: event.at,
            candidate: current.validation.candidate,
        })
        const changed = await changeSubmission(tx, current, event, {
            approval,
            automaticApproval: baseline.basis,
            nextCheckAt: expiresOrRecheck(current),
        })
        return { result: true, audit: changed.audit }
    })
}
