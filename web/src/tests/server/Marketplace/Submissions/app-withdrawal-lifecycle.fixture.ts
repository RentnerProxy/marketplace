import { expect, vi } from 'bun:test'
import { parseApproval, type Publication } from '@rentnerproxy/app-contracts'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    auditLogs,
    marketplaceAppAutoUpdates as settings,
    marketplaceAppWithdrawals as withdrawals,
    marketplaceReleaseNotifications as notifications,
    marketplaceRepositoryClaims as claims,
    marketplaceSubmissions as submissions,
    permissions,
    staffAccounts,
    staffUserPermissions,
    users,
} from '@/db/schema.ts'
import { catalogPublisherWorkflow } from '@/lib/Marketplace/catalogPublication.ts'
import { maintainerWithdrawalVersion } from '@/lib/Marketplace/catalogWithdrawal.ts'
import {
    getAppDetailService,
    listPublishedAppsService,
} from '@/server/AppStore/catalog.service.ts'
import { PermissionDeniedError } from '@/server/Auth/authorization.errors.ts'
import {
    confirmAppWithdrawalService,
    listPendingAppWithdrawalsService,
    requestAppWithdrawalService,
} from '@/server/Marketplace/Submissions/app-withdrawal.service.ts'
import { leaseRegisteredAppForReleasePoll } from '@/server/Marketplace/Submissions/auto-update-settings.service.ts'
import { stopSubmissionService } from '@/server/Marketplace/Submissions/decision.service.ts'
import { repositoryChallenge } from '@/server/Marketplace/Submissions/ownership.service.ts'
import {
    authorizePublicationAttemptService,
    confirmCatalogRevocationService,
    getCatalogPublicationWorkService,
    listCatalogPublicationWorkService,
    reconcileCatalogPublisherService,
} from '@/server/Marketplace/Submissions/publication.service.ts'
import { acceptReleaseNotificationService } from '@/server/Marketplace/Submissions/release-notification.service.ts'
import { submissionDetailService } from '@/server/Marketplace/Submissions/submission-detail.service.ts'
import {
    readSubmission,
    storedSubmissionJson,
} from '@/server/Marketplace/Submissions/submission-store.service.ts'
import {
    admitAutomaticCandidateService,
    submitCandidateService,
} from '@/server/Marketplace/Submissions/submit.service.ts'
import {
    fixtureCandidate,
    fixtureClaim,
    fixtureRequest,
    fixtureSubmission,
    repository,
} from './submission.fixture.ts'

function identity(row: { id: string; approval: { revision: number } }) {
    return { submissionId: row.id, approvalRevision: row.approval.revision }
}

export async function exerciseAppWithdrawalLifecycle() {
    const accounts = await db
        .insert(users)
        .values(
            (['public', 'public', 'staff'] as const).map(
                (accountType, index) => ({
                    accountType,
                    username: 'withdrawal-' + crypto.randomUUID(),
                    email: crypto.randomUUID() + '@example.test',
                    passwordHash: 'fixture',
                    emailVerifiedAt: index === 1 ? null : new Date(),
                    isActive: true,
                }),
            ),
        )
        .returning({ id: users.id })
    const [owner, other, reviewer] = accounts.map(({ id }) => id)
    const claim = fixtureClaim(crypto.randomUUID(), owner)
    const otherClaim = fixtureClaim(crypto.randomUUID(), other)
    const claimIds = [claim.id, otherClaim.id]
    const appId =
        fixtureSubmission(claim).appId +
        '-withdrawal-' +
        crypto.randomUUID().slice(0, 8)
    const siblingId = appId + '-sibling'
    const releaseId = '82071'
    const manual = { ...fixtureRequest(claim.id, '2.0.0'), appId }
    const manualStarted = Promise.withResolvers<void>()
    const manualRelease = Promise.withResolvers<void>()
    const run = {
        repositoryId: pipeline.repositoryId,
        workflowPath: catalogPublisherWorkflow,
        workflowCommit: 'b'.repeat(40),
        runId: '91343',
        attempt: 1,
    }
    const originalToken = process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
    process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = 'fixture-token'
    let hasRepositoryProof = true
    let proofClaimId = claim.id
    let fixturePermissionId: string | undefined
    const auditAppId = sql<string>`${storedSubmissionJson(auditLogs.newValues)}->>'appId'`
    const originalFetch = fetch
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(
            async (input: Parameters<typeof fetch>[0]) => {
                const url = new URL(String(input))
                expect(url.origin).toBe('https://api.github.com')
                const source = '/repos/' + repository.full_name
                if (url.pathname === source) return Response.json(repository)
                if (url.pathname === source + '/contents/' + pipeline.proofPath)
                    return hasRepositoryProof
                        ? Response.json({
                              type: 'file',
                              encoding: 'base64',
                              content: Buffer.from(
                                  repositoryChallenge(proofClaimId),
                              ).toString('base64'),
                          })
                        : new Response(null, { status: 404 })
                if (url.pathname === source + '/git/commits/' + manual.commit) {
                    manualStarted.resolve()
                    await manualRelease.promise
                    return Response.json({ sha: manual.commit })
                }
                expect(url.pathname).toEndWith(
                    `/runs/${run.runId}/attempts/${run.attempt}`,
                )
                return Response.json({
                    id: Number(run.runId),
                    run_attempt: run.attempt,
                    path: run.workflowPath,
                    event: 'schedule',
                    head_branch: pipeline.branch,
                    head_sha: run.workflowCommit,
                    status: 'completed',
                    repository: { id: Number(run.repositoryId) },
                    head_repository: { id: Number(run.repositoryId) },
                })
            },
            { preconnect: originalFetch.preconnect },
        ),
    )
    try {
        await db.insert(staffAccounts).values({ userId: reviewer })
        const key = PERMISSIONS.ADMIN_MARKETPLACE_REVIEW
        const [createdPermission] = await db
            .insert(permissions)
            .values({ key, name: key, description: 'Withdrawal test fixture.' })
            .onConflictDoNothing()
            .returning({ id: permissions.id })
        fixturePermissionId = createdPermission?.id
        const [reviewPermission] = await db
            .select({ id: permissions.id })
            .from(permissions)
            .where(eq(permissions.key, key))
        await db
            .insert(staffUserPermissions)
            .values({ userId: reviewer, permissionId: reviewPermission.id })

        await db.insert(claims).values([claim, otherClaim])
        const [baseline, sibling, approved, inFlight, abandoned] =
            await Promise.all([
                prepare(claim, appId, '1.2.3', 'published'),
                prepare(otherClaim, siblingId, '1.2.3', 'published'),
                prepare(claim, appId, '1.2.4', 'approved'),
                prepare(claim, appId, '1.2.5', 'publishing'),
                prepare(claim, appId, '1.2.6', 'publishing'),
            ])
        await db
            .insert(submissions)
            .values([baseline, sibling, approved, inFlight, abandoned])
        expect(await submissionDetailService(baseline.id, owner)).toMatchObject(
            {
                appWithdrawal: 'available',
                registrationId: claim.id,
            },
        )
        await expect(requestAppWithdrawalService(appId, other)).rejects.toThrow(
            'submissionConflict',
        )
        proofClaimId = otherClaim.id
        await expect(
            requestAppWithdrawalService(siblingId, other),
        ).rejects.toBeInstanceOf(PermissionDeniedError)
        proofClaimId = claim.id
        hasRepositoryProof = false
        await expect(requestAppWithdrawalService(appId, owner)).rejects.toThrow(
            'ownershipChanged',
        )
        hasRepositoryProof = true
        await expect(
            submitCandidateService(
                {
                    ...fixtureRequest(claim.id),
                    appId,
                    version: maintainerWithdrawalVersion,
                },
                owner,
            ),
        ).rejects.toThrow('submissionConflict')
        expect(await notify(claim)).toBe(true)

        const racingSubmission = submitCandidateService(manual, owner)
        const checkedRace = racingSubmission.catch((error: unknown) => error)
        await Promise.race([
            manualStarted.promise,
            racingSubmission.then(() => {
                throw new Error('Expected the manual submission to await proof')
            }),
        ])
        try {
            expect(
                await Promise.all([
                    requestAppWithdrawalService(appId, owner),
                    requestAppWithdrawalService(appId, owner),
                ]),
            ).toEqual([{ status: 'pending' }, { status: 'pending' }])
        } finally {
            manualRelease.resolve()
        }
        expect(await checkedRace).toHaveProperty(
            'message',
            'submissionConflict',
        )
        const queued = (await listPendingAppWithdrawalsService()).find(
            (entry) => entry.appId === appId,
        )
        if (!queued) throw new Error('Expected pending app withdrawal')
        expect(await notify(claim)).toBe(false)
        expect(await notify(otherClaim)).toBe(true)
        expect((await leaseRegisteredAppForReleasePoll())?.appId).toBe(
            siblingId,
        )
        expect(
            await admitAutomaticCandidateService(baseline, claim, '2.0.0', {
                id: '83227',
                tag: 'v2.0.0',
                commit: manual.commit,
            }),
        ).toBe('settled')
        expect(await submissionDetailService(baseline.id, owner)).toMatchObject(
            {
                appWithdrawal: 'pending',
                registrationId: undefined,
                status: 'published',
            },
        )
        expect(await getAppDetailService({ appId }, null)).not.toBeNull()
        expect(await readSubmission(approved.id)).toMatchObject({
            status: 'withdrawn',
            publicationDispatchAt: null,
            nextCheckAt: null,
        })
        const queue = await listCatalogPublicationWorkService()
        expect(queue.some((item) => item.submissionId === approved.id)).toBe(
            false,
        )
        expect(queue).toContainEqual(
            expect.objectContaining({
                submissionId: inFlight.id,
                kind: 'recover',
            }),
        )
        expect(
            (await listCatalogPublicationWorkService(false)).map(
                (item) => item.submissionId,
            ),
        ).not.toContain(inFlight.id)
        await expect(
            authorizePublicationAttemptService({ ...identity(inFlight), run }),
        ).rejects.toThrow('submissionConflict')
        expect(
            await getCatalogPublicationWorkService(identity(inFlight)),
        ).toMatchObject({
            revocation: null,
            stoppedByAppWithdrawal: true,
        })
        expect(
            await reconcileCatalogPublisherService(identity(inFlight), run, {
                catalogRevision: 11,
                publishedAt: new Date().toISOString(),
                release: inFlight.approval.candidate.release,
            }),
        ).toBe('published')
        const laterRun = { ...run, runId: '91344' }
        const reset = { neverPromoted: true as const, previousRun: run }
        expect(
            await reconcileCatalogPublisherService(
                identity(abandoned),
                laterRun,
                reset,
            ),
        ).toBe('withdrawn')
        expect(
            await reconcileCatalogPublisherService(
                identity(abandoned),
                laterRun,
                reset,
            ),
        ).toBe('withdrawn')
        expect(await readSubmission(abandoned.id)).toMatchObject({
            publication: null,
            publicationRun: null,
        })

        const confirmation = { ...queued, catalogRevision: 12 }
        await expect(
            confirmAppWithdrawalService({
                ...confirmation,
                requestedAt: new Date(0).toISOString(),
            }),
        ).rejects.toThrow('submissionConflict')
        expect(
            await Promise.all([
                confirmAppWithdrawalService(confirmation),
                confirmAppWithdrawalService(confirmation),
            ]),
        ).toEqual([{ status: 'withdrawn' }, { status: 'withdrawn' }])
        hasRepositoryProof = false
        expect(await requestAppWithdrawalService(appId, owner)).toEqual({
            status: 'withdrawn',
        })
        expect(
            (await listPendingAppWithdrawalsService()).some(
                (entry) => entry.appId === appId,
            ),
        ).toBe(false)
        expect(await getAppDetailService({ appId }, null)).toBeNull()
        const publishedAppIds = (await listPublishedAppsService(null)).map(
            (app) => app.appId,
        )
        expect(publishedAppIds).toContain(siblingId)
        expect(publishedAppIds).not.toContain(appId)
        expect(await submissionDetailService(baseline.id, owner)).toMatchObject(
            {
                appWithdrawal: 'withdrawn',
                registrationId: undefined,
                status: 'published',
            },
        )
        expect(await readSubmission(baseline.id)).toMatchObject({
            publication: baseline.publication,
        })
        const publishedInFlight = await readSubmission(inFlight.id)
        const revocation = {
            id: inFlight.id,
            revision: publishedInFlight.revision,
            reason: 'Security review.',
        }
        await expect(
            stopSubmissionService(revocation, owner, 'revoked'),
        ).rejects.toBeInstanceOf(PermissionDeniedError)
        await stopSubmissionService(revocation, reviewer, 'revoked')
        const work = await getCatalogPublicationWorkService(identity(inFlight))
        expect(work.revocation).toMatchObject({
            appId,
            version: inFlight.version,
            reason: 'security',
        })
        if (!work.revocation) throw new Error('Expected security revocation')
        expect(await listCatalogPublicationWorkService(false)).toContainEqual(
            expect.objectContaining({
                submissionId: inFlight.id,
                kind: 'revoke',
            }),
        )
        expect(
            await confirmCatalogRevocationService(
                identity(inFlight),
                13,
                work.revocation,
            ),
        ).toBe('revoked')

        const actions = await db
            .select({ action: auditLogs.action, actor: auditLogs.actorUserId })
            .from(auditLogs)
            .where(
                and(
                    eq(auditAppId, appId),
                    inArray(auditLogs.action, [
                        'marketplace.app.withdrawal_requested',
                        'marketplace.app.withdrawal_confirmed',
                    ]),
                ),
            )
        expect(actions).toHaveLength(2)
        expect(actions).toContainEqual({
            action: 'marketplace.app.withdrawal_confirmed',
            actor: null,
        })
        expect(actions).toContainEqual({
            action: 'marketplace.app.withdrawal_requested',
            actor: owner,
        })
    } finally {
        manualRelease.resolve()
        fetchMock.mockRestore()
        if (originalToken === undefined)
            delete process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
        else process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = originalToken
        await db
            .delete(auditLogs)
            .where(inArray(auditAppId, [appId, siblingId]))
        await db
            .delete(notifications)
            .where(
                and(
                    eq(notifications.repositoryId, claim.repositoryId),
                    eq(notifications.releaseId, releaseId),
                ),
            )
        await db
            .delete(settings)
            .where(inArray(settings.appId, [appId, siblingId]))
        await db.delete(withdrawals).where(eq(withdrawals.appId, appId))
        await db
            .delete(submissions)
            .where(inArray(submissions.claimId, claimIds))
        await db.delete(claims).where(inArray(claims.id, claimIds))
        await db
            .delete(users)
            .where(inArray(users.id, [owner, other, reviewer]))
        if (fixturePermissionId)
            await db
                .delete(permissions)
                .where(eq(permissions.id, fixturePermissionId))
    }

    function notify(registration: typeof claim) {
        return acceptReleaseNotificationService({
            registrationId: registration.id,
            releaseId,
            repositoryId: registration.repositoryId,
            repositoryOwnerId: registration.ownerId,
        })
    }

    async function prepare(
        registration: typeof claim,
        id: string,
        version: string,
        status: 'approved' | 'publishing' | 'published',
    ) {
        const draft = fixtureSubmission(registration)
        const row = {
            ...draft,
            request: { ...draft.request, appId: id, version },
            appId: id,
            version,
            status,
            revision: 4,
            nextCheckAt: new Date(),
            publicationDispatchAt: new Date(),
        }
        const { receipt, evidence, bundle } = await fixtureCandidate(
            row,
            registration,
        )
        const approval = parseApproval({
            formatVersion: 1,
            id: row.id,
            revision: 3,
            actorId: owner,
            approvedAt: new Date().toISOString(),
            candidate: receipt.candidate,
        })
        const publication: Publication | null =
            status === 'published'
                ? {
                      formatVersion: 1,
                      id: row.id,
                      approvalId: row.id,
                      approvalRevision: approval.revision,
                      publishedAt: new Date().toISOString(),
                      catalogRevision: 10,
                      run,
                      release: receipt.candidate.release,
                  }
                : null
        return {
            ...row,
            validation: {
                candidate: receipt.candidate,
                report: receipt.report,
                evidence,
                bundle,
            },
            approval,
            publicationRun: status === 'approved' ? null : run,
            publication,
        }
    }
}
