import { currentPublishedSubmission } from './auto-update-settings.service.ts'
import {
    readAppWithdrawal,
    readClaim,
    readSubmission,
    stoppedByAppWithdrawal,
} from './submission-store.service.ts'

export async function submissionDetailService(
    id: string,
    submitterId?: string,
) {
    const row = await readSubmission(id, submitterId)
    const ownerPublication =
        submitterId && row.status === 'published' && row.publication
    const [{ repository }, current, withdrawal] = await Promise.all([
        readClaim(row.claimId),
        ownerPublication ? currentPublishedSubmission(row.appId) : undefined,
        ownerPublication ? readAppWithdrawal(row.appId) : undefined,
    ])
    let appWithdrawal: 'available' | 'pending' | 'withdrawn' | undefined
    if (withdrawal?.claimId === row.claimId) {
        appWithdrawal =
            withdrawal.catalogRevision === null ? 'pending' : 'withdrawn'
    } else if (!withdrawal && current?.claimId === row.claimId) {
        appWithdrawal = 'available'
    }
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
        appWithdrawal,
        registrationId: appWithdrawal === 'available' ? row.claimId : undefined,
        revocationPending:
            (row.status === 'withdrawn' || row.status === 'revoked') &&
            !stoppedByAppWithdrawal(row) &&
            Boolean(row.publicationRun || row.publication) &&
            !row.history.some(({ revocation }) => revocation),
    }
}
