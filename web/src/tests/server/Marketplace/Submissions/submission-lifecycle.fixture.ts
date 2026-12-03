import { expect, vi } from 'bun:test'
import fixtures from '@rentnerproxy/app-contracts/fixtures.json'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { RATE_LIMITS } from '@/config/security.config.ts'
import { db } from '@/db'
import {
    auditLogs,
    marketplaceAppAutoUpdates,
    marketplaceOfficialApps,
    marketplaceRepositoryClaims,
    marketplaceSubmissions,
    permissions,
    publicAccounts,
    staffAccounts,
    staffUserPermissions,
    users,
} from '@/db/schema.ts'
import type { SubmissionArtifact } from '@/lib/Marketplace/Types/submission.types.ts'
import {
    automaticCatalogApprovalActorId,
    catalogPublicationQueue,
    catalogPublisherWorkflow,
} from '@/lib/Marketplace/catalogPublication.ts'
import {
    decideCandidateService,
    invalidateSubmission,
    stopSubmissionService,
} from '@/server/Marketplace/Submissions/decision.service.ts'
import { InvalidCandidateError } from '@/server/Marketplace/Submissions/candidate-run.service.ts'
import {
    isAutomaticApprovalCurrent,
    tryAutomaticApproval,
} from '@/server/Marketplace/Submissions/auto-update-approval.service.ts'
import {
    getAppAutoUpdateStatusService,
    setAppAutoUpdatesPausedService,
} from '@/server/Marketplace/Submissions/auto-update-settings.service.ts'
import * as githubCredentials from '@/server/Marketplace/Submissions/github-credentials.service.ts'
import {
    getFirstReleaseChoicesService,
    getFirstReleasePreviewService,
    submitFirstReleaseService,
} from '@/server/Marketplace/Submissions/first-release-submission.service.ts'
import { pollRegisteredMarketplaceRelease } from '@/server/Marketplace/Submissions/release-automation.worker.ts'
import { PermissionDeniedError } from '@/server/Auth/authorization.errors.ts'
import {
    changeOfficialAppService,
    listOfficialAppsService,
} from '@/server/Marketplace/Submissions/namespace.service.ts'
import {
    authorizeDraftCleanupService,
    authorizePublicationAttemptService,
    confirmCatalogRevocationService,
    deferCatalogPublicationWorkService,
    getApprovedPublicationService,
    getCatalogPublicationWorkService,
    listCatalogPublicationWorkService,
    listPendingPublicationsService,
    reconcileCatalogPublisherService,
    reconcilePublicationService,
} from '@/server/Marketplace/Submissions/publication.service.ts'
import {
    createRepositoryClaimService,
    listRepositoryClaimsService,
    submitAutomaticCandidateService,
    submitCandidateService,
    writeFirstReleaseCandidate,
} from '@/server/Marketplace/Submissions/submit.service.ts'
import { submissionDetailService } from '@/server/Marketplace/Submissions/submission-detail.service.ts'
import {
    readClaim,
    readSubmission,
    listSubmissionsService,
    type Submission,
} from '@/server/Marketplace/Submissions/submission-store.service.ts'
import { reconcileNextSubmissionService } from '@/server/Marketplace/Submissions/validation.worker.ts'
import {
    fixtureCandidate,
    fixtureRequest,
    fixtureSubmission,
    repository,
} from './submission.fixture.ts'

type Claim = typeof marketplaceRepositoryClaims.$inferSelect

vi.mock('@/server/Realtime/publish.service.ts', () => ({
    publishAuditLogCreatedService: vi.fn(async () => {}),
}))

function legacySubmissionJson(value: object) {
    return sql`to_jsonb(${JSON.stringify(value)}::text)`
}

async function user(accountType: 'public' | 'staff') {
    const suffix = crypto.randomUUID()
    const [row] = await db
        .insert(users)
        .values({
            accountType,
            username: 'submissions-' + suffix,
            email: suffix + '@example.test',
            passwordHash: 'fixture',
            emailVerifiedAt: new Date(),
            isActive: true,
        })
        .returning({ id: users.id })
    await db
        .insert(accountType === 'staff' ? staffAccounts : publicAccounts)
        .values({ userId: row.id })
    return row.id
}

async function makeDue(id: string) {
    await db
        .update(marketplaceSubmissions)
        .set({ nextCheckAt: new Date(0) })
        .where(eq(marketplaceSubmissions.id, id))
}

export async function exerciseSubmissionLifecycle() {
    const owner = await user('public')
    const staff = await user('staff')
    const oldToken = process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
    const token = 'fixture-actions-token'
    process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = token
    let challenge: string | undefined
    const dispatches: Array<{ method: string | undefined; body: unknown }> = []
    const discoveryPages: number[] = []
    const fixturePermissionIds: string[] = []
    let proofRemoved = false
    let publisherRunStatus = 'in_progress'
    let fixture: Awaited<ReturnType<typeof fixtureCandidate>> | undefined
    let repositoryIdentity = repository
    const officialAppId = 'rentnerproxy.fixture-' + crypto.randomUUID()
    const onboardingAppId = 'rentnerproxy.onboard-' + crypto.randomUUID()
    const onboardingTree = 'e'.repeat(40)
    const onboardingBlob = 'f'.repeat(40)
    let onboardingConfig: Buffer | undefined
    const submissionsCreated: string[] = []

    const mockGitHub = async (
        input: Parameters<typeof fetch>[0],
        init: Parameters<typeof fetch>[1],
    ) => {
        const url = new URL(String(input))
        if (
            url.hostname === 'submission-fixture.blob.core.windows.net' &&
            fixture
        ) {
            expect(new Headers(init?.headers).has('authorization')).toBe(false)
            return new Response(fixture.contents)
        }
        expect(url.hostname).toBe('api.github.com')
        const source = '/repos/' + repositoryIdentity.full_name
        if (url.pathname.startsWith(source)) {
            expect(new Headers(init?.headers).get('authorization')).toBe(
                'Bearer ' + token,
            )
            if (url.pathname === source)
                return Response.json(repositoryIdentity)
            if (url.pathname === source + '/contents/' + pipeline.proofPath) {
                expect(url.search).toBe('')
                if (proofRemoved) return new Response(null, { status: 404 })
                return Response.json({
                    type: 'file',
                    encoding: 'base64',
                    content: Buffer.from(challenge ?? '').toString('base64'),
                })
            }
            if (url.pathname.startsWith(source + '/git/commits/')) {
                return Response.json({
                    sha: url.pathname.split('/').at(-1),
                    tree: { sha: onboardingTree },
                })
            }
            if (
                onboardingConfig &&
                url.pathname === source + '/git/trees/' + onboardingTree
            ) {
                return Response.json({
                    sha: onboardingTree,
                    truncated: false,
                    tree: [
                        {
                            path: 'app.config.json',
                            mode: '100644',
                            type: 'blob',
                            sha: onboardingBlob,
                            size: onboardingConfig.length,
                        },
                    ],
                })
            }
            if (
                onboardingConfig &&
                url.pathname === source + '/git/blobs/' + onboardingBlob
            ) {
                return Response.json({
                    sha: onboardingBlob,
                    size: onboardingConfig.length,
                    encoding: 'base64',
                    content: onboardingConfig.toString('base64'),
                })
            }
            if (url.pathname === source + '/releases/92535') {
                return Response.json({
                    id: 92535,
                    tag_name: 'v9000.0.0',
                    draft: false,
                    prerelease: false,
                    published_at: '2026-10-25T02:00:00Z',
                })
            }
            if (url.pathname === source + '/releases') {
                return Response.json([
                    {
                        id: 92534,
                        tag_name: 'v8999.0.0',
                        draft: false,
                        prerelease: false,
                        published_at: '2026-10-25T02:00:00Z',
                    },
                    {
                        id: 92535,
                        tag_name: 'v9000.0.0',
                        draft: false,
                        prerelease: false,
                        published_at: '2026-10-25T02:00:00Z',
                    },
                ])
            }
            if (url.pathname === source + '/releases/92534')
                return new Response(null, { status: 404 })
            if (url.pathname === source + '/git/ref/tags/v9000.0.0') {
                return Response.json({
                    ref: 'refs/tags/v9000.0.0',
                    object: { type: 'commit', sha: 'a'.repeat(40) },
                })
            }
        }
        expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer ' + token,
        )
        const actions = '/repos/' + pipeline.repository + '/actions/'
        if (
            url.pathname ===
            actions + 'workflows/' + pipeline.workflowId + '/dispatches'
        ) {
            const body: unknown = JSON.parse(String(init?.body))
            dispatches.push({ method: init?.method, body })
            if (dispatches.length === 1) {
                return new Response(null, {
                    status: 429,
                    headers: { 'retry-after': '120' },
                })
            }
            throw new Error('Synthetic lost dispatch response')
        }
        if (!fixture) throw new Error('Candidate fixture has not been set')
        const { run, evidence, bundle, receipt } = fixture
        const githubRun = {
            ...run,
            id: Number(run.id),
            workflow_id: Number(run.workflow_id),
            repository: { id: Number(run.repository.id) },
            head_repository: { id: Number(run.head_repository.id) },
        }
        const runPath = actions + 'runs/' + run.id
        const publisherAttempt = /^runs\/(7777|8888)\/attempts\/1$/.exec(
            url.pathname.slice(actions.length),
        )
        if (publisherAttempt) {
            return Response.json({
                ...githubRun,
                id: Number(publisherAttempt[1]),
                path: catalogPublisherWorkflow,
                event: 'schedule',
                status: publisherRunStatus,
            })
        }
        const bundleArtifact = artifact(
            bundle,
            receipt.submissionId + '-' + run.id + '-1-bundle',
        )
        const evidenceArtifact = artifact(evidence, 'submission-1.json')

        if (
            url.pathname ===
            actions + 'workflows/' + pipeline.workflowId + '/runs'
        ) {
            const page = Number(url.searchParams.get('page'))
            discoveryPages.push(page)
            return Response.json({
                total_count: 101,
                workflow_runs:
                    page === 1
                        ? [
                              ...Array.from({ length: 99 }, () => ({
                                  display_title: 'Unrelated workflow',
                              })),
                              githubRun,
                          ]
                        : [githubRun],
            })
        }
        if (url.pathname === runPath) return Response.json(githubRun)
        if (url.pathname === runPath + '/artifacts') {
            return Response.json({
                artifacts: [bundleArtifact, evidenceArtifact],
            })
        }
        if (url.pathname === actions + 'artifacts/' + bundle.id)
            return Response.json(bundleArtifact)
        if (url.pathname === actions + 'artifacts/' + evidence.id)
            return Response.json(evidenceArtifact)
        if (url.pathname === actions + 'artifacts/' + evidence.id + '/zip') {
            return Response.redirect(
                'https://submission-fixture.blob.core.windows.net/receipt',
                302,
            )
        }
        throw new Error('Unexpected GitHub request')

        function artifact(value: SubmissionArtifact, name: string) {
            return {
                id: Number(value.id),
                name,
                size_in_bytes: value.sizeBytes,
                digest: 'sha256:' + value.sha256,
                expired: false,
                expires_at: value.expiresAt,
                workflow_run: {
                    id: Number(run.id),
                    repository_id: Number(pipeline.repositoryId),
                    head_repository_id: Number(pipeline.repositoryId),
                    head_branch: pipeline.branch,
                    head_sha: run.head_sha,
                },
            }
        }
    }
    const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
            Object.assign(mockGitHub, { preconnect: fetch.preconnect }),
        )
    try {
        const reviewerPermission = await grant(
            PERMISSIONS.ADMIN_MARKETPLACE_REVIEW,
        )
        const namespacePermission = await grant(
            PERMISSIONS.ADMIN_MARKETPLACE_NAMESPACE,
        )
        await grant(PERMISSIONS.ADMIN_SUPER_USER)
        const created = await createRepositoryClaimService(
            repository.full_name,
            owner,
        )
        expect(
            await createRepositoryClaimService(repository.full_name, owner),
        ).toEqual(created)
        expect(await listRepositoryClaimsService(owner)).toEqual({
            claims: [created],
            buildsEnabled: true,
        })
        const claim = await readClaim(created.id, owner)
        const request = fixtureRequest(claim.id)
        submissionsCreated.push(request.requestId)
        await expect(submitCandidateService(request, staff)).rejects.toThrow(
            'submissionConflict',
        )
        await expect(submitCandidateService(request, owner)).rejects.toThrow(
            'ownershipChanged',
        )
        challenge = created.challenge
        await expect(
            submitCandidateService(
                { ...request, appId: 'rentnerproxy.monitoring' },
                owner,
            ),
        ).rejects.toThrow('ownershipChanged')
        const [first, duplicate] = await Promise.all([
            submitCandidateService(request, owner),
            submitCandidateService(request, owner),
        ])
        expect(first).toEqual(duplicate)
        expect(
            (await listSubmissionsService(0, owner)).submissions.map(
                ({ id }) => id,
            ),
        ).toEqual([first.id])
        expect((await listSubmissionsService(0, staff)).submissions).toEqual([])
        await expect(
            submitCandidateService(
                { ...request, requestId: crypto.randomUUID() },
                owner,
            ),
        ).rejects.toThrow('submissionConflict')
        await expect(submissionDetailService(first.id, staff)).rejects.toThrow(
            'submissionConflict',
        )
        await Promise.all([
            reconcileNextSubmissionService(),
            reconcileNextSubmissionService(),
        ])
        const rateLimited = await readSubmission(first.id)
        expect(rateLimited).toMatchObject({
            status: 'validating',
            dispatchRequestedAt: null,
            buildRunId: null,
        })
        expect(rateLimited.history.at(-1)).toMatchObject({
            failure: 'dispatchRateLimited',
        })
        expect(rateLimited.nextCheckAt!.getTime()).toBeGreaterThan(
            Date.now() + 100_000,
        )
        await makeDue(first.id)
        await reconcileNextSubmissionService()
        const lost = await readSubmission(first.id)
        expect(lost).toMatchObject({ status: 'validating', buildRunId: null })
        fixture = await fixtureCandidate(lost, claim)
        expect(dispatches).toEqual(
            Array.from({ length: 2 }, () => ({
                method: 'POST',
                body: {
                    ref: 'main',
                    return_run_details: true,
                    inputs: {
                        source_repository: claim.repository,
                        source_commit: request.commit,
                        source_path: request.path,
                        publisher_name: request.publisherName,
                        submission_id: lost.buildKey,
                    },
                },
            })),
        )
        await makeDue(first.id)
        await reconcileNextSubmissionService()
        const validated = await readSubmission(first.id)
        expect(discoveryPages).toEqual([1, 2])
        expect(dispatches).toHaveLength(2)
        expect(validated.status).toBe('awaitingReview')
        const candidate = fixture.receipt.candidate
        expect(validated.validation?.candidate).toEqual(candidate)
        // A validated candidate awaiting review is not publication work.
        expect(
            (await listCatalogPublicationWorkService()).map(
                ({ submissionId }) => submissionId,
            ),
        ).not.toContain(first.id)
        await expect(
            getCatalogPublicationWorkService({
                submissionId: first.id,
                approvalRevision: validated.revision,
            }),
        ).rejects.toThrow('submissionConflict')
        const input = {
            id: first.id,
            revision: validated.revision,
            candidateId: candidate.id,
            action: 'approve' as const,
            reason: 'Reviewed both package digests and requested capabilities.',
        }
        await expect(
            decideCandidateService(
                { ...input, candidateId: '0'.repeat(64) },
                staff,
                async () => {},
            ),
        ).rejects.toThrow('submissionConflict')
        await expect(
            decideCandidateService(input, staff, async () => {
                await db
                    .delete(staffUserPermissions)
                    .where(
                        and(
                            eq(staffUserPermissions.userId, staff),
                            eq(
                                staffUserPermissions.permissionId,
                                reviewerPermission,
                            ),
                        ),
                    )
            }),
        ).rejects.toBeInstanceOf(PermissionDeniedError)
        await db
            .insert(staffUserPermissions)
            .values({ userId: staff, permissionId: reviewerPermission })
        const decisions = await Promise.allSettled([
            decideCandidateService(input, staff, async () => {}),
            decideCandidateService(
                { ...input, reason: 'Concurrent review.' },
                staff,
                async () => {},
            ),
        ])
        expect(
            decisions.filter(({ status }) => status === 'fulfilled'),
        ).toHaveLength(1)
        const approved = await readSubmission(first.id)
        expect(approved.publicationDispatchAt).toBeInstanceOf(Date)
        const approval = approved.approval
        if (!approval) throw new Error('Expected an approval')
        expect(approval.actorId).toBe(staff)
        expect(approval.candidate).toEqual(candidate)
        expect(approved.publication).toBeNull()
        const firstPublisher = {
            ...candidate.build,
            workflowPath: catalogPublisherWorkflow,
            runId: '7777',
        }
        const decisionReason = approved.history.at(-1)?.reason
        if (!decisionReason) throw new Error('Expected a review reason')
        await expect(
            decideCandidateService(
                { ...input, reason: decisionReason },
                staff,
                async () => {},
            ),
        ).resolves.toEqual({ id: first.id })
        expect(await listPendingPublicationsService()).toContainEqual({
            submissionId: first.id,
            approvalRevision: approval.revision,
        })
        const [storedApproval] = await db
            .select({
                approval: sql`jsonb_typeof(${marketplaceSubmissions.approval})`,
                history: sql`jsonb_typeof(${marketplaceSubmissions.history})`,
            })
            .from(marketplaceSubmissions)
            .where(eq(marketplaceSubmissions.id, first.id))
        expect(storedApproval).toEqual({ approval: 'object', history: 'array' })

        await db
            .update(marketplaceSubmissions)
            .set({
                approval: legacySubmissionJson(approval),
                history: legacySubmissionJson(approved.history),
            })
            .where(eq(marketplaceSubmissions.id, first.id))
        const queue: unknown = await Response.json({
            items: await listCatalogPublicationWorkService(),
        }).json()
        expect(catalogPublicationQueue.parse(queue).items).toContainEqual({
            submissionId: first.id,
            approvalRevision: approval.revision,
            revision: approved.revision,
            kind: 'publish',
            run: null,
        })
        const failedPrefix = Array.from({ length: 20 }, (_, index) => {
            const queuedRequest = fixtureRequest(claim.id, `1.4.${index}`)
            return {
                ...fixtureSubmission(claim),
                id: queuedRequest.requestId,
                version: queuedRequest.version,
                request: queuedRequest,
                status: 'approved' as const,
                revision: approval.revision,
                approval: { ...approval, id: queuedRequest.requestId },
                createdAt: new Date(
                    approved.createdAt.getTime() - 20_000 + index,
                ),
                nextCheckAt: null,
            }
        })
        const prefixIds = failedPrefix.map(({ id }) => id)
        await db.insert(marketplaceSubmissions).values(failedPrefix)
        const blockedQueue = await listCatalogPublicationWorkService()
        expect(blockedQueue.map(({ submissionId }) => submissionId)).toEqual(
            prefixIds,
        )
        await Promise.all(
            blockedQueue.map((item) =>
                deferCatalogPublicationWorkService(item, firstPublisher),
            ),
        )
        expect(
            (await listCatalogPublicationWorkService()).map(
                ({ submissionId }) => submissionId,
            ),
        ).toContain(first.id)
        const firstBlocked = blockedQueue[0]
        if (!firstBlocked) throw new Error('Expected a deferred queue item')
        const deferredRow = await readSubmission(firstBlocked.submissionId)
        expect(deferredRow.publicationRetryAt?.getTime() ?? 0).toBeGreaterThan(
            Date.now(),
        )
        await db
            .delete(marketplaceSubmissions)
            .where(inArray(marketplaceSubmissions.id, prefixIds))

        // Only the review status authorizes publication. A stored approval on an
        // unreviewed row must neither queue nor hand off the candidate.
        const unreviewed = Array.from(
            ['submitted', 'awaitingReview'] as const,
            (status, index) => {
                const unreviewedRequest = fixtureRequest(
                    claim.id,
                    `1.5.${index}`,
                )
                return {
                    ...fixtureSubmission(claim),
                    id: unreviewedRequest.requestId,
                    version: unreviewedRequest.version,
                    request: unreviewedRequest,
                    status,
                    revision: approval.revision,
                    validation: approved.validation,
                    approval: { ...approval, id: unreviewedRequest.requestId },
                    nextCheckAt: null,
                }
            },
        )
        await db.insert(marketplaceSubmissions).values(unreviewed)
        const reviewedQueue = (await listCatalogPublicationWorkService()).map(
            ({ submissionId }) => submissionId,
        )
        expect(reviewedQueue).toContain(first.id)
        /* oxlint-disable no-await-in-loop -- check each unreviewed status in order */
        for (const row of unreviewed) {
            const identity = {
                submissionId: row.id,
                approvalRevision: approval.revision,
            }
            expect(reviewedQueue).not.toContain(row.id)
            await expect(
                getCatalogPublicationWorkService(identity),
            ).rejects.toThrow('submissionConflict')
            await expect(
                authorizePublicationAttemptService({
                    ...identity,
                    run: firstPublisher,
                }),
            ).rejects.toThrow('submissionConflict')
            expect(await readSubmission(row.id)).toMatchObject({
                status: row.status,
                revision: approval.revision,
                publicationRun: null,
            })
        }
        /* oxlint-enable no-await-in-loop */
        await db.delete(marketplaceSubmissions).where(
            inArray(
                marketplaceSubmissions.id,
                unreviewed.map(({ id }) => id),
            ),
        )
        expect(approved.history.map(({ status }) => status)).toEqual([
            'submitted',
            'validating',
            'validating',
            'validating',
            'awaitingReview',
            'approved',
        ])
        await db
            .update(marketplaceSubmissions)
            .set({
                nextCheckAt: new Date(Date.now() + 500_000),
            })
            .where(eq(marketplaceSubmissions.id, first.id))
        await invalidateSubmission(
            approved,
            new InvalidCandidateError('expiredEvidence'),
            approved.nextCheckAt,
        )
        expect((await readSubmission(first.id)).status).toBe('approved')

        const publication = {
            submissionId: approved.id,
            approvalRevision: approval.revision,
        }
        expect(
            (await getApprovedPublicationService(publication)).bundle,
        ).toEqual(fixture.bundle)
        const firstAttempt = {
            ...publication,
            run: firstPublisher,
        }
        const interrupted = {
            ...publication,
            run: { ...firstAttempt.run, runId: '8888' },
        }
        const promoted = {
            ...publication,
            run: { ...firstAttempt.run, runId: '9999' },
        }
        await expect(
            authorizePublicationAttemptService({
                ...publication,
                run: candidate.build,
            }),
        ).rejects.toThrow('submissionConflict')
        const authorized =
            await authorizePublicationAttemptService(firstAttempt)
        expect(await authorizePublicationAttemptService(firstAttempt)).toEqual(
            authorized,
        )
        const [storedAttempt] = await db
            .select({
                run: sql`jsonb_typeof(${marketplaceSubmissions.publicationRun})`,
            })
            .from(marketplaceSubmissions)
            .where(eq(marketplaceSubmissions.id, first.id))
        expect(storedAttempt?.run).toBe('object')
        await db
            .update(marketplaceSubmissions)
            .set({ publicationRun: legacySubmissionJson(firstAttempt.run) })
            .where(eq(marketplaceSubmissions.id, first.id))
        expect(await listCatalogPublicationWorkService()).toContainEqual({
            ...publication,
            revision: authorized.revision,
            kind: 'recover',
            run: firstAttempt.run,
        })
        const observedApproval = { ...publication, revision: approved.revision }
        expect(authorized.revision).toBe(observedApproval.revision + 1)
        await expect(
            deferCatalogPublicationWorkService(
                observedApproval,
                interrupted.run,
            ),
        ).rejects.toThrow('submissionConflict')
        await expect(
            deferCatalogPublicationWorkService(observedApproval, {
                ...firstPublisher,
                attempt: firstPublisher.attempt + 1,
            }),
        ).rejects.toThrow('submissionConflict')
        await expect(
            deferCatalogPublicationWorkService(
                {
                    ...observedApproval,
                    revision: observedApproval.revision - 1,
                },
                firstPublisher,
            ),
        ).rejects.toThrow('submissionConflict')
        await expect(
            deferCatalogPublicationWorkService(
                observedApproval,
                firstPublisher,
            ),
        ).resolves.toBe('publishing')
        expect(
            (await listCatalogPublicationWorkService()).some(
                ({ submissionId }) => submissionId === first.id,
            ),
        ).toBe(false)
        const abortAttempt = {
            neverPromoted: true as const,
            previousRun: { runId: '7777', attempt: 1 },
        }
        await expect(
            reconcileCatalogPublisherService(
                publication,
                firstAttempt.run,
                abortAttempt,
            ),
        ).rejects.toThrow('submissionConflict')
        await expect(
            reconcileCatalogPublisherService(
                publication,
                promoted.run,
                abortAttempt,
            ),
        ).rejects.toThrow('submissionConflict')
        publisherRunStatus = 'completed'
        await expect(
            reconcileCatalogPublisherService(
                publication,
                promoted.run,
                abortAttempt,
            ),
        ).resolves.toBe('approved')
        await expect(
            reconcileCatalogPublisherService(
                publication,
                promoted.run,
                abortAttempt,
            ),
        ).resolves.toBe('approved')
        await expect(
            authorizePublicationAttemptService(firstAttempt),
        ).rejects.toThrow('submissionConflict')

        await authorizePublicationAttemptService(interrupted)
        const takeover = {
            ...promoted,
            previousRun: {
                runId: interrupted.run.runId,
                attempt: interrupted.run.attempt,
            },
        }
        publisherRunStatus = 'in_progress'
        await expect(
            authorizePublicationAttemptService(takeover),
        ).rejects.toThrow('submissionConflict')
        expect((await readSubmission(first.id)).publicationRun).toEqual(
            interrupted.run,
        )
        publisherRunStatus = 'completed'
        await expect(
            authorizePublicationAttemptService({
                ...takeover,
                previousRun: abortAttempt.previousRun,
            }),
        ).rejects.toThrow('submissionConflict')
        await authorizePublicationAttemptService(takeover)
        await authorizePublicationAttemptService(takeover)
        expect(await readSubmission(first.id)).toMatchObject({
            status: 'publishing',
            publicationRun: promoted.run,
        })
        await expect(
            authorizePublicationAttemptService({
                ...takeover,
                previousRun: abortAttempt.previousRun,
            }),
        ).rejects.toThrow('submissionConflict')
        await expect(
            reconcileCatalogPublisherService(publication, promoted.run, {
                neverPromoted: true,
                previousRun: takeover.previousRun,
            }),
        ).rejects.toThrow('submissionConflict')
        const receipt = {
            formatVersion: 1 as const,
            id: approved.id,
            approvalId: approval.id,
            approvalRevision: approval.revision,
            publishedAt: new Date().toISOString(),
            catalogRevision: 19,
            run: promoted.run,
            release: candidate.release,
        }
        const signedCatalog = {
            formatVersion: 1 as const,
            revision: 19,
            releases: [receipt.release],
            revocations: [],
        }
        await expect(
            reconcilePublicationService(firstAttempt, {
                receipt,
                signedCatalog,
            }),
        ).rejects.toThrow('submissionConflict')
        await expect(
            reconcilePublicationService(promoted, {
                receipt,
                signedCatalog: { ...signedCatalog, revision: 20 },
            }),
        ).rejects.toThrow()
        await expect(
            reconcileCatalogPublisherService(
                publication,
                promoted.run,
                receipt,
            ),
        ).resolves.toBe('published')
        await expect(
            reconcilePublicationService(promoted, { receipt, signedCatalog }),
        ).resolves.toBe('published')
        const published = await readSubmission(first.id)
        expect(published.publicationDispatchAt).toBeNull()
        const upcoming = {
            id: '92535',
            tag: 'v9000.0.0',
            commit: 'a'.repeat(40),
        }
        const registeredClaim = await readClaim(published.claimId)
        expect(await getAppAutoUpdateStatusService(published.appId)).toEqual({
            paused: false,
        })
        await expect(
            setAppAutoUpdatesPausedService(
                { appId: published.appId, paused: true },
                owner,
            ),
        ).rejects.toBeInstanceOf(PermissionDeniedError)
        expect(
            await setAppAutoUpdatesPausedService(
                { appId: published.appId, paused: true },
                staff,
            ),
        ).toEqual({ paused: true })
        expect(
            await submitAutomaticCandidateService(
                published,
                registeredClaim,
                '9000.0.0',
                upcoming,
            ),
        ).toBeNull()
        expect(
            await setAppAutoUpdatesPausedService(
                { appId: published.appId, paused: false },
                staff,
            ),
        ).toEqual({ paused: false })
        const installation = vi
            .spyOn(githubCredentials, 'candidateInstallationGitHubToken')
            .mockResolvedValue(token)
        const { signal } = new AbortController()
        try {
            await Promise.all([
                pollRegisteredMarketplaceRelease(signal),
                pollRegisteredMarketplaceRelease(signal),
            ])
        } finally {
            installation.mockRestore()
        }
        const queued = await db
            .select({
                id: marketplaceSubmissions.id,
                version: marketplaceSubmissions.version,
            })
            .from(marketplaceSubmissions)
            .where(
                and(
                    eq(marketplaceSubmissions.appId, published.appId),
                    inArray(marketplaceSubmissions.version, [
                        '8999.0.0',
                        '9000.0.0',
                    ]),
                ),
            )
        expect(queued.map(({ version }) => version)).toEqual(['9000.0.0'])
        const ids = queued.map(({ id }) => id)
        submissionsCreated.push(...ids)
        expect(ids).toHaveLength(1)
        const [automaticId] = ids
        expect(await readSubmission(automaticId)).toMatchObject({
            status: 'submitted',
            automaticRelease: upcoming,
            automaticApproval: null,
            approval: null,
            request: { commit: upcoming.commit, version: '9000.0.0' },
            history: [{ actorId: null }],
        })
        const autoCandidate = await fixtureCandidate(
            await readSubmission(automaticId),
            registeredClaim,
            '96587',
        )
        await db
            .update(marketplaceSubmissions)
            .set({
                status: 'awaitingReview',
                nextCheckAt: null,
                validation: {
                    candidate: autoCandidate.receipt.candidate,
                    report: autoCandidate.receipt.report,
                    bundle: autoCandidate.bundle,
                    evidence: autoCandidate.evidence,
                },
            })
            .where(eq(marketplaceSubmissions.id, automaticId))
        const awaiting = await readSubmission(automaticId)
        expect(
            await tryAutomaticApproval(awaiting, registeredClaim, token),
        ).toBe(true)
        const automatic = await readSubmission(automaticId)
        expect(automatic).toMatchObject({
            status: 'approved',
            approval: { actorId: automaticCatalogApprovalActorId },
            automaticApproval: {
                baselineId: published.id,
                baselineCatalogRevision: published.publication?.catalogRevision,
                baselineCandidateId: published.validation?.candidate.id,
            },
            publicationDispatchAt: expect.any(Date),
        })
        expect(automatic.history.at(-1)).toMatchObject({
            status: 'approved',
            actorId: null,
        })
        expect(
            await db.transaction((tx) =>
                isAutomaticApprovalCurrent(automatic, tx),
            ),
        ).toBe(true)
        await setAppAutoUpdatesPausedService(
            { appId: published.appId, paused: true },
            staff,
        )
        expect(
            await db.transaction((tx) =>
                isAutomaticApprovalCurrent(automatic, tx),
            ),
        ).toBe(false)
        await db
            .delete(marketplaceSubmissions)
            .where(eq(marketplaceSubmissions.id, automaticId))
        await db
            .delete(marketplaceAppAutoUpdates)
            .where(eq(marketplaceAppAutoUpdates.appId, published.appId))
        await stopSubmissionService(
            {
                id: first.id,
                revision: published.revision,
                reason: 'Security issue',
            },
            staff,
            'revoked',
        )
        expect(await submissionDetailService(first.id, owner)).toMatchObject({
            status: 'revoked',
            revocationPending: true,
            publication: receipt,
        })
        expect(await listCatalogPublicationWorkService()).toContainEqual({
            ...publication,
            revision: published.revision + 1,
            kind: 'revoke',
            run: promoted.run,
        })
        const { revocation } =
            await getCatalogPublicationWorkService(publication)
        const stopEvent = (await readSubmission(first.id)).history.at(-1)
        if (!stopEvent || !revocation)
            throw new Error('Expected a revocation intent')
        expect(revocation).toEqual({
            appId: candidate.release.appId,
            version: candidate.release.version,
            reason: 'security',
            revokedAt: stopEvent.at,
        })
        await expect(
            confirmCatalogRevocationService(publication, 19, revocation),
        ).rejects.toThrow('submissionConflict')
        await expect(
            confirmCatalogRevocationService(publication, 20, revocation),
        ).resolves.toBe('revoked')
        const confirmed = await readSubmission(first.id)
        await db
            .update(marketplaceSubmissions)
            .set({ history: legacySubmissionJson(confirmed.history) })
            .where(eq(marketplaceSubmissions.id, first.id))
        await expect(
            confirmCatalogRevocationService(publication, 20, revocation),
        ).resolves.toBe('revoked')
        expect(
            (await getCatalogPublicationWorkService(publication)).revocation,
        ).toEqual(revocation)
        expect(
            (await listCatalogPublicationWorkService()).some(
                ({ submissionId }) => submissionId === first.id,
            ),
        ).toBe(false)
        expect(
            (await submissionDetailService(first.id, owner)).revocationPending,
        ).toBe(false)
        const audience = await submissionDetailService(first.id, owner)
        expect(
            audience.history.every(({ actorId }) => actorId === undefined),
        ).toBe(true)

        const stagedRequest = fixtureRequest(claim.id, '1.2.6')
        submissionsCreated.push(stagedRequest.requestId)
        const staged = {
            ...fixtureSubmission(claim),
            id: stagedRequest.requestId,
            version: stagedRequest.version,
            request: stagedRequest,
        }
        const stagedBundle = await fixtureCandidate(staged, claim)
        const stagedApproval = {
            ...approval,
            id: staged.id,
            candidate: stagedBundle.receipt.candidate,
        }
        const stagedIdentity = {
            submissionId: staged.id,
            approvalRevision: stagedApproval.revision,
        }
        const stagedRevision = stagedApproval.revision + 1
        await db.insert(marketplaceSubmissions).values({
            ...staged,
            status: 'publishing',
            revision: stagedRevision,
            validation: {
                candidate: stagedBundle.receipt.candidate,
                report: stagedBundle.receipt.report,
                bundle: stagedBundle.bundle,
                evidence: stagedBundle.evidence,
            },
            approval: stagedApproval,
            publicationRun: firstAttempt.run,
            nextCheckAt: null,
        })
        const deferred = { ...stagedIdentity, revision: stagedRevision }
        await expect(
            deferCatalogPublicationWorkService(deferred, firstPublisher),
        ).resolves.toBe('publishing')
        expect(
            (await listCatalogPublicationWorkService()).some(
                ({ submissionId }) => submissionId === staged.id,
            ),
        ).toBe(false)
        await stopSubmissionService(
            { id: staged.id, revision: stagedRevision, reason: 'Cancelled' },
            owner,
            'withdrawn',
        )
        const stopped = await getCatalogPublicationWorkService(stagedIdentity)
        if (!stopped.revocation)
            throw new Error('Expected a staged-release revocation')
        const stagedRevocation = stopped.revocation
        expect(stagedRevocation.reason).toBe('withdrawn')
        await expect(
            deferCatalogPublicationWorkService(deferred, firstPublisher),
        ).rejects.toThrow('submissionConflict')
        expect(
            (await submissionDetailService(staged.id, owner)).revocationPending,
        ).toBe(true)
        expect(await listCatalogPublicationWorkService()).toContainEqual({
            ...stagedIdentity,
            revision: stagedRevision + 1,
            kind: 'recover',
            run: firstAttempt.run,
        })
        await expect(
            confirmCatalogRevocationService(
                stagedIdentity,
                21,
                stagedRevocation,
            ),
        ).rejects.toThrow('submissionConflict')
        publisherRunStatus = 'in_progress'
        const cleanup = {
            ...stagedIdentity,
            previousRun: abortAttempt.previousRun,
        }
        await expect(authorizeDraftCleanupService(cleanup)).rejects.toThrow(
            'submissionConflict',
        )
        await expect(
            confirmCatalogRevocationService(
                stagedIdentity,
                21,
                stagedRevocation,
                abortAttempt.previousRun,
            ),
        ).rejects.toThrow('submissionConflict')
        publisherRunStatus = 'completed'
        await expect(
            authorizeDraftCleanupService({
                ...cleanup,
                previousRun: takeover.previousRun,
            }),
        ).rejects.toThrow('submissionConflict')
        await expect(authorizeDraftCleanupService(cleanup)).resolves.toBe(
            'withdrawn',
        )
        expect((await readSubmission(staged.id)).revision).toBe(
            stagedRevision + 1,
        )
        await expect(
            confirmCatalogRevocationService(
                stagedIdentity,
                21,
                stagedRevocation,
                abortAttempt.previousRun,
            ),
        ).resolves.toBe('revoked')
        await expect(
            confirmCatalogRevocationService(
                stagedIdentity,
                21,
                stagedRevocation,
                abortAttempt.previousRun,
            ),
        ).resolves.toBe('revoked')
        await expect(
            reconcileCatalogPublisherService(
                stagedIdentity,
                promoted.run,
                abortAttempt,
            ),
        ).rejects.toThrow('submissionConflict')
        expect(await readSubmission(staged.id)).toMatchObject({
            status: 'revoked',
            publication: null,
            publicationRun: firstAttempt.run,
        })
        await expect(authorizeDraftCleanupService(cleanup)).rejects.toThrow(
            'submissionConflict',
        )
        expect(
            (await submissionDetailService(staged.id, owner)).revocationPending,
        ).toBe(false)
        expect(
            (await listCatalogPublicationWorkService()).some(
                ({ submissionId }) => submissionId === staged.id,
            ),
        ).toBe(false)

        const laterRequest = fixtureRequest(claim.id, '1.2.4')
        submissionsCreated.push(laterRequest.requestId)
        const later = await submitCandidateService(laterRequest, owner)
        expect(await readSubmission(later.id)).toMatchObject({
            status: 'submitted',
            approval: null,
            publication: null,
        })
        proofRemoved = true
        await reconcileNextSubmissionService()
        expect((await readSubmission(later.id)).history.at(-1)).toMatchObject({
            status: 'failed',
            failure: 'ownershipChanged',
        })

        proofRemoved = false
        const withdrawnRequest = fixtureRequest(claim.id, '1.2.5')
        submissionsCreated.push(withdrawnRequest.requestId)
        const submittedForWithdrawal = await submitCandidateService(
            withdrawnRequest,
            owner,
        )
        await stopSubmissionService(
            {
                id: submittedForWithdrawal.id,
                revision: 1,
                reason: 'Superseded',
            },
            owner,
            'withdrawn',
        )
        expect(await readSubmission(submittedForWithdrawal.id)).toMatchObject({
            status: 'withdrawn',
            nextCheckAt: null,
        })

        repositoryIdentity = {
            ...repository,
            full_name: 'RentnerProxy/submission-fixture',
            owner: { id: Number(pipeline.officialOwnerId) },
        }
        const official = await createRepositoryClaimService(
            repositoryIdentity.full_name,
            owner,
        )
        challenge = official.challenge
        const officialRequest = {
            ...fixtureRequest(official.id),
            appId: officialAppId,
        }
        submissionsCreated.push(officialRequest.requestId)
        await expect(
            submitCandidateService(officialRequest, owner),
        ).rejects.toThrow('ownershipChanged')
        const assign = {
            appId: officialAppId,
            claimId: official.id,
            revision: 0,
        }
        await expect(changeOfficialAppService(assign, staff)).rejects.toThrow(
            'submissionConflict',
        )
        const [assignment] = await db
            .insert(marketplaceOfficialApps)
            .values({ ...assign, revision: 1 })
            .returning()
        expect(await changeOfficialAppService(assign, staff)).toEqual(
            assignment,
        )
        expect(await listOfficialAppsService()).toContainEqual(assignment)
        const officialSubmission = await submitCandidateService(
            officialRequest,
            owner,
        )
        await expect(
            changeOfficialAppService({ ...assign, claimId: null }, staff),
        ).rejects.toThrow('submissionConflict')
        await changeOfficialAppService(
            { ...assign, claimId: null, revision: assignment.revision },
            staff,
        )
        await reconcileNextSubmissionService()
        expect(
            (await readSubmission(officialSubmission.id)).history.at(-1),
        ).toMatchObject({
            status: 'failed',
            failure: 'ownershipChanged',
        })
        repositoryIdentity = repository
        challenge = created.challenge
        const waitingRequest = fixtureRequest(claim.id, '1.3.0')
        submissionsCreated.push(waitingRequest.requestId)
        const waiting = await submitCandidateService(waitingRequest, owner)
        const otherIntents = Array.from(
            { length: RATE_LIMITS.marketplaceBuildBudget.limit },
            () => ({
                ...fixtureSubmission(claim),
                status: 'failed' as const,
                nextCheckAt: null,
            }),
        )
        await db.insert(marketplaceSubmissions).values(otherIntents)
        await reconcileNextSubmissionService()
        expect(await readSubmission(waiting.id)).toMatchObject({
            status: 'submitted',
            dispatchRequestedAt: null,
            buildRunId: null,
        })
        expect(dispatches).toHaveLength(2)

        // Store an approved candidate directly, as the review would have left it.
        const insertApproved = async (
            submission: Submission,
            submissionClaim: Claim,
            runId: string,
        ) => {
            submissionsCreated.push(submission.id)
            const bundle = await fixtureCandidate(
                submission,
                submissionClaim,
                runId,
            )
            const stored = {
                ...approval,
                id: submission.id,
                actorId: staff,
                candidate: bundle.receipt.candidate,
            }
            await db.insert(marketplaceSubmissions).values({
                ...submission,
                status: 'approved',
                revision: stored.revision,
                buildRunId: bundle.run.id,
                validation: {
                    candidate: bundle.receipt.candidate,
                    report: bundle.receipt.report,
                    bundle: bundle.bundle,
                    evidence: bundle.evidence,
                },
                approval: stored,
                nextCheckAt: null,
            })
            fixture = bundle
            const identity = {
                submissionId: submission.id,
                approvalRevision: stored.revision,
            }
            // The handoff is valid before the guarded change happens.
            expect(
                (await getApprovedPublicationService(identity)).approval,
            ).toEqual(stored)
            return { identity, approval: stored }
        }

        // A reviewer who loses review authority after approving cannot start the
        // publication. The approval stays recorded, but the row fails closed.
        const demotedRequest = fixtureRequest(claim.id, '1.6.0')
        const demoted = await insertApproved(
            {
                ...fixtureSubmission(claim),
                id: demotedRequest.requestId,
                version: demotedRequest.version,
                request: demotedRequest,
            },
            claim,
            '9002',
        )
        await db
            .delete(staffUserPermissions)
            .where(
                and(
                    eq(staffUserPermissions.userId, staff),
                    eq(staffUserPermissions.permissionId, reviewerPermission),
                ),
            )
        await expect(
            authorizePublicationAttemptService({
                ...demoted.identity,
                run: firstPublisher,
            }),
        ).rejects.toThrow('submissionConflict')
        const revokedApproval = await readSubmission(demotedRequest.requestId)
        expect(revokedApproval).toMatchObject({
            status: 'failed',
            approval: demoted.approval,
            publicationRun: null,
            nextCheckAt: null,
        })
        expect(revokedApproval.history.at(-1)).toMatchObject({
            status: 'failed',
            failure: 'approvalRevoked',
        })
        expect(
            (await listCatalogPublicationWorkService()).some(
                ({ submissionId }) => submissionId === demotedRequest.requestId,
            ),
        ).toBe(false)
        await db
            .insert(staffUserPermissions)
            .values({ userId: staff, permissionId: reviewerPermission })
        // Restoring the permission does not revive the failed approval.
        await expect(
            authorizePublicationAttemptService({
                ...demoted.identity,
                run: firstPublisher,
            }),
        ).rejects.toThrow('submissionConflict')

        // Reassigning an official app after approval invalidates the approval, even
        // when the app returns to the same repository claim under a new revision.
        repositoryIdentity = {
            ...repository,
            full_name: 'RentnerProxy/submission-fixture',
            owner: { id: Number(pipeline.officialOwnerId) },
        }
        challenge = official.challenge
        const reassigned = await changeOfficialAppService(
            { ...assign, revision: assignment.revision + 1 },
            staff,
        )
        const officialClaim = await readClaim(official.id)
        const namespacedRequest = {
            ...fixtureRequest(official.id, '1.6.1'),
            appId: officialAppId,
        }
        const namespaced = await insertApproved(
            {
                ...fixtureSubmission(officialClaim),
                id: namespacedRequest.requestId,
                appId: officialAppId,
                version: namespacedRequest.version,
                request: namespacedRequest,
                namespaceRevision: reassigned.revision,
            },
            officialClaim,
            '9003',
        )
        const unassigned = await changeOfficialAppService(
            { ...assign, claimId: null, revision: reassigned.revision },
            staff,
        )
        const returned = await changeOfficialAppService(
            { ...assign, revision: unassigned.revision },
            staff,
        )
        expect(returned).toMatchObject({
            claimId: official.id,
            revision: reassigned.revision + 2,
        })
        await expect(
            authorizePublicationAttemptService({
                ...namespaced.identity,
                run: firstPublisher,
            }),
        ).rejects.toThrow('ownershipChanged')
        const reassignedApproval = await readSubmission(
            namespacedRequest.requestId,
        )
        expect(reassignedApproval).toMatchObject({
            status: 'failed',
            approval: namespaced.approval,
            publicationRun: null,
        })
        expect(reassignedApproval.history.at(-1)).toMatchObject({
            status: 'failed',
            failure: 'ownershipChanged',
        })

        const staffClaim = await createRepositoryClaimService(
            repositoryIdentity.full_name,
            staff,
        )
        challenge = staffClaim.challenge
        const {
            target: _target,
            source: _source,
            ...appConfig
        } = fixtures.manifest
        onboardingConfig = Buffer.from(
            JSON.stringify({
                ...appConfig,
                id: onboardingAppId,
                version: '9000.0.0',
            }),
        )
        const preview = { claimId: staffClaim.id, releaseId: '92535' }
        const onboarding = {
            ...preview,
            requestId: crypto.randomUUID(),
            commit: 'a'.repeat(40),
            path: '.',
            official: true,
        }
        submissionsCreated.push(onboarding.requestId)

        await expect(
            getFirstReleaseChoicesService(staffClaim.id, owner),
        ).rejects.toThrow('submissionConflict')
        expect(
            (await getFirstReleaseChoicesService(staffClaim.id, staff))[0],
        ).toMatchObject({ id: '92535', tag: 'v9000.0.0' })
        expect(
            await getFirstReleasePreviewService(preview, staff),
        ).toMatchObject({
            commit: onboarding.commit,
            module: {
                appId: onboardingAppId,
                publisherName: 'RentnerProxy',
                canAssignOfficial: true,
            },
        })
        await expect(
            submitFirstReleaseService(
                { ...onboarding, commit: 'b'.repeat(40) },
                staff,
            ),
        ).rejects.toThrow('releaseChanged')

        await db
            .delete(staffUserPermissions)
            .where(
                and(
                    eq(staffUserPermissions.userId, staff),
                    eq(staffUserPermissions.permissionId, namespacePermission),
                ),
            )
        await expect(
            submitFirstReleaseService(onboarding, staff),
        ).rejects.toBeInstanceOf(PermissionDeniedError)
        await db
            .insert(staffUserPermissions)
            .values({ userId: staff, permissionId: namespacePermission })

        // A conflicting candidate ID rolls the new namespace assignment back as well.
        await expect(
            submitFirstReleaseService(
                { ...onboarding, requestId: first.id },
                staff,
            ),
        ).rejects.toThrow('submissionConflict')
        expect(
            (await listOfficialAppsService()).some(
                ({ appId }) => appId === onboardingAppId,
            ),
        ).toBe(false)
        await expect(
            submitFirstReleaseService(onboarding, staff),
        ).resolves.toEqual({ id: onboarding.requestId })
        const submitted = await readSubmission(onboarding.requestId, staff)
        expect(submitted).toMatchObject({
            status: 'submitted',
            automaticRelease: null,
            namespaceRevision: 1,
            request: {
                appId: onboardingAppId,
                commit: onboarding.commit,
                initialReleaseId: onboarding.releaseId,
                publisherName: 'RentnerProxy',
                display: appConfig.display,
            },
        })
        expect(await listOfficialAppsService()).toContainEqual({
            appId: onboardingAppId,
            claimId: staffClaim.id,
            revision: 1,
        })
        const staffClaimRow = await readClaim(staffClaim.id, staff)
        const laterVersion = {
            ...submitted.request,
            requestId: crypto.randomUUID(),
            version: '9000.1.0',
        }
        const nextRelease = { releaseId: '92536', official: false }
        await expect(
            writeFirstReleaseCandidate(
                laterVersion,
                staffClaimRow,
                nextRelease,
            ),
        ).rejects.toThrow('initialReleaseInReview')

        const ordinary = {
            ...submitted.request,
            appId: staffClaim.namespace + '.ordinary',
            requestId: crypto.randomUUID(),
        }
        submissionsCreated.push(ordinary.requestId)
        const ordinaryRelease = {
            releaseId: onboarding.releaseId,
            official: false,
        }
        await writeFirstReleaseCandidate(
            ordinary,
            staffClaimRow,
            ordinaryRelease,
        )
        await expect(
            writeFirstReleaseCandidate(ordinary, staffClaimRow, {
                ...ordinaryRelease,
                official: true,
            }),
        ).rejects.toThrow('submissionConflict')
        await expect(
            submitFirstReleaseService(
                { ...onboarding, requestId: ordinary.requestId },
                staff,
            ),
        ).rejects.toThrow('submissionConflict')

        // An accepted request remains identifiable while the source cannot be read.
        onboardingConfig = undefined
        await expect(
            submitFirstReleaseService(onboarding, staff),
        ).resolves.toEqual({ id: submitted.id })
        await expect(
            submitFirstReleaseService(
                { ...onboarding, official: false },
                staff,
            ),
        ).resolves.toEqual({ id: submitted.id })
        await expect(
            submitFirstReleaseService(
                { ...onboarding, releaseId: '92534' },
                staff,
            ),
        ).rejects.toThrow('submissionConflict')
        fixture = await fixtureCandidate(submitted, staffClaimRow, '9004')
        const reviewed = fixture.receipt.candidate
        await db
            .update(marketplaceSubmissions)
            .set({
                status: 'awaitingReview',
                revision: 2,
                buildRunId: fixture.run.id,
                dispatchRequestedAt: submitted.createdAt,
                validation: {
                    candidate: reviewed,
                    report: fixture.receipt.report,
                    bundle: fixture.bundle,
                    evidence: fixture.evidence,
                },
            })
            .where(eq(marketplaceSubmissions.id, submitted.id))
        await expect(
            decideCandidateService(
                {
                    id: submitted.id,
                    revision: 2,
                    candidateId: reviewed.id,
                    action: 'approve',
                    reason: 'Green candidate CI.',
                },
                staff,
                async () => {},
            ),
        ).resolves.toEqual({ id: submitted.id })
        const selfApproved = await readSubmission(submitted.id)
        expect(selfApproved).toMatchObject({
            status: 'approved',
            approval: { actorId: staff },
        })
        await db
            .update(marketplaceSubmissions)
            .set({
                status: 'published',
                publication: {
                    formatVersion: 1,
                    id: submitted.id,
                    approvalId: submitted.id,
                    approvalRevision: 3,
                    publishedAt: new Date().toISOString(),
                    catalogRevision: 102,
                    run: firstPublisher,
                    release: reviewed.release,
                },
            })
            .where(eq(marketplaceSubmissions.id, submitted.id))
        await expect(
            writeFirstReleaseCandidate(
                laterVersion,
                staffClaimRow,
                nextRelease,
            ),
        ).rejects.toThrow('initialReleasePublished')
    } finally {
        fetchMock.mockRestore()
        if (oldToken === undefined)
            delete process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
        else process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = oldToken
        await db
            .delete(marketplaceAppAutoUpdates)
            .where(
                inArray(
                    marketplaceAppAutoUpdates.appId,
                    db
                        .select({ appId: marketplaceSubmissions.appId })
                        .from(marketplaceSubmissions)
                        .where(eq(marketplaceSubmissions.submitterId, owner)),
                ),
            )
        await db
            .delete(marketplaceSubmissions)
            .where(inArray(marketplaceSubmissions.submitterId, [owner, staff]))
        await db
            .delete(marketplaceOfficialApps)
            .where(
                inArray(marketplaceOfficialApps.appId, [
                    officialAppId,
                    onboardingAppId,
                ]),
            )
        await db
            .delete(marketplaceRepositoryClaims)
            .where(
                inArray(marketplaceRepositoryClaims.submitterId, [
                    owner,
                    staff,
                ]),
            )
        await db
            .delete(auditLogs)
            .where(
                or(
                    inArray(auditLogs.actorUserId, [owner, staff]),
                    inArray(
                        sql<string>`${auditLogs.newValues}->>'submissionId'`,
                        submissionsCreated,
                    ),
                ),
            )
        await db.delete(users).where(inArray(users.id, [owner, staff]))
        await db
            .delete(permissions)
            .where(inArray(permissions.id, fixturePermissionIds))
    }

    async function grant(key: string) {
        const [created] = await db
            .insert(permissions)
            .values({ key, name: key, description: 'Submission test fixture.' })
            .onConflictDoNothing()
            .returning({ id: permissions.id })
        if (created) fixturePermissionIds.push(created.id)
        const [permission] = await db
            .select({ id: permissions.id })
            .from(permissions)
            .where(eq(permissions.key, key))
        await db
            .insert(staffUserPermissions)
            .values({ userId: staff, permissionId: permission.id })
        return permission.id
    }
}
