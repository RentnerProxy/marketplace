import type { z } from 'zod'
import type {
    Approval,
    Candidate,
    Publication,
} from '@rentnerproxy/app-contracts'
import type { validationReport } from '../candidateEvidence.ts'
import type { submitInput } from '@/features/Marketplace/validation.ts'
import type { CatalogRevocation } from '../catalogPublication.ts'

export type SubmissionInput = z.output<typeof submitInput>

export type SubmissionStatus =
    | 'submitted'
    | 'validating'
    | 'awaitingReview'
    | 'approved'
    | 'publishing'
    | 'published'
    | 'rejected'
    | 'failed'
    | 'withdrawn'
    | 'revoked'

export type SubmissionFailure =
    | 'dispatchFailed'
    | 'dispatchRateLimited'
    | 'dispatchUnconfirmed'
    | 'buildFailed'
    | 'buildTimedOut'
    | 'invalidEvidence'
    | 'expiredEvidence'
    | 'ownershipChanged'
    | 'approvalRevoked'

export type SubmissionArtifact = {
    id: string
    sha256: string
    sizeBytes: number
    expiresAt: string
}

export type ValidatedSubmission = {
    candidate: Candidate
    report: z.output<typeof validationReport>
    bundle: SubmissionArtifact
    evidence: SubmissionArtifact
}

export type SubmissionEvent = {
    revision: number
    status: SubmissionStatus
    at: string
    actorId: string | null
    reason?: string
    failure?: SubmissionFailure
    appWithdrawal?: true
    publicationRun?: PublicationRun
    previousPublicationRun?: PublicationRun
    revocation?: { catalogRevision: number; entry: CatalogRevocation }
}

export type PublicationRun = Publication['run']
export type SubmissionApproval = Approval

export type AutomaticRelease = { id: string; tag: string; commit: string }

export type AutomaticApproval = {
    baselineId: string
    baselineCatalogRevision: number
    baselineCandidateId: string
}
