import { currentPublishedSubmission } from './auto-update-settings.service.ts'
import { readClaim, readSubmission } from './submission-store.service.ts'

export async function submissionDetailService(
    id: string,
    submitterId?: string,
) {
    const row = await readSubmission(id, submitterId)
    const [{ repository }, current] = await Promise.all([
        readClaim(row.claimId),
        submitterId && row.status === 'published' && row.publication
            ? currentPublishedSubmission(row.appId)
            : undefined,
    ])
    return {
        id: row.id,
        repository,
        request: row.request,
        status: row.status,
        revision: row.revision,
        validation: row.validation,
        buildRunId: row.buildRunId,
        history: row.history.map(
            ({
                actorId,
                publicationRun,
                previousPublicationRun,
                ...event
            }) => ({
                ...event,
                actorId: submitterId ? undefined : actorId,
                publicationRun: submitterId ? undefined : publicationRun,
                previousPublicationRun: submitterId
                    ? undefined
                    : previousPublicationRun,
            }),
        ),
        publication: row.publication,
        registrationId:
            current?.claimId === row.claimId ? row.claimId : undefined,
        revocationPending:
            (row.status === 'withdrawn' || row.status === 'revoked') &&
            Boolean(row.publicationRun || row.publication) &&
            !row.history.some(({ revocation }) => revocation),
    }
}
