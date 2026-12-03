import type { z } from 'zod'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import {
    type firstReleaseSourceInput,
    type firstReleaseSubmissionInput,
    submitInput,
} from '@/features/Marketplace/validation.ts'
import { canAssignOfficialAppService } from '../account-access.service.ts'
import { currentPublishedSubmission } from './auto-update-settings.service.ts'
import {
    getFirstReleaseSourceService,
    listFirstReleaseOptionsService,
} from './first-release-source.service.ts'
import { candidateBuildsConfigured } from './github-credentials.service.ts'
import { readOfficialAssignment } from './namespace.service.ts'
import {
    readClaim,
    SubmissionConflictError,
} from './submission-store.service.ts'
import {
    readSubmittedRequest,
    writeFirstReleaseCandidate,
} from './submit.service.ts'

export async function getFirstReleaseChoicesService(
    claimId: string,
    actor: string,
) {
    const claim = await readClaim(claimId, actor)
    return listFirstReleaseOptionsService(claim)
}

export async function getFirstReleasePreviewService(
    input: z.output<typeof firstReleaseSourceInput>,
    actor: string,
) {
    const claim = await readClaim(input.claimId, actor)
    const release = await getFirstReleaseSourceService(
        claim,
        input.releaseId,
        input.path,
    )
    if (!release.module) return { ...release, module: null }

    const { appId } = release.module
    const official =
        appId.startsWith(pipeline.officialNamespace + '.') &&
        claim.ownerId === pipeline.officialOwnerId
    const [published, assignment] = await Promise.all([
        currentPublishedSubmission(appId),
        official ? readOfficialAssignment(appId) : undefined,
    ])
    const officialAssigned = assignment?.claimId === claim.id
    const canManageAssignment =
        official &&
        !published &&
        !officialAssigned &&
        (await canAssignOfficialAppService(actor))
    return {
        ...release,
        module: {
            ...release.module,
            publisherName: claim.repository.split('/')[0],
            isPublished: Boolean(published),
            officialAssigned,
            canAssignOfficial: canManageAssignment && !assignment?.claimId,
            canManageOfficialAssignment:
                canManageAssignment && Boolean(assignment?.claimId),
        },
    }
}

export async function submitFirstReleaseService(
    input: z.output<typeof firstReleaseSubmissionInput>,
    actor: string,
) {
    // A retry can recover a committed submission even if GitHub is now unavailable.
    const existing = await readSubmittedRequest(input.requestId, actor)
    if (existing) {
        if (
            existing.request.claimId !== input.claimId ||
            existing.request.commit !== input.commit ||
            existing.request.path !== input.path ||
            (input.official && existing.namespaceRevision === null)
        )
            throw new SubmissionConflictError()
        return { id: existing.id }
    }
    if (!candidateBuildsConfigured()) throw new Error('buildsUnavailable')
    const claim = await readClaim(input.claimId, actor)
    const release = await getFirstReleaseSourceService(
        claim,
        input.releaseId,
        input.path,
    )
    if (release.commit !== input.commit) throw new Error('releaseChanged')
    if (!release.module) throw new Error('releaseMetadataUnavailable')

    const request = submitInput.parse({
        ...release.module,
        requestId: input.requestId,
        claimId: claim.id,
        commit: release.commit,
        targets: pipeline.targets,
        publisherName: claim.repository.split('/')[0],
    })
    return writeFirstReleaseCandidate(request, claim, input.official)
}
