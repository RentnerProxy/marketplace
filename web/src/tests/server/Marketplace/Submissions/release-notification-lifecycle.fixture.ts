import { expect, vi } from 'bun:test'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    auditLogs,
    marketplaceAppAutoUpdates as settings,
    marketplaceReleaseDeliveries as deliveries,
    marketplaceReleaseNotifications as notifications,
    marketplaceRepositoryClaims as claims,
    marketplaceSubmissions as submissions,
} from '@/db/schema.ts'
import { leaseRegisteredAppForReleasePoll } from '@/server/Marketplace/Submissions/auto-update-settings.service.ts'
import * as githubCredentials from '@/server/Marketplace/Submissions/github-credentials.service.ts'
import {
    candidateNamespace,
    repositoryChallenge,
} from '@/server/Marketplace/Submissions/ownership.service.ts'
import {
    acceptReleaseNotificationService,
    processNextReleaseNotificationService,
} from '@/server/Marketplace/Submissions/release-notification.service.ts'
import { readClaim } from '@/server/Marketplace/Submissions/submission-store.service.ts'
import {
    fixtureCandidate,
    fixtureClaim,
    fixtureSubmission,
    repository,
} from './submission.fixture.ts'

export async function exerciseReleaseNotificationLifecycle() {
    const original = fixtureClaim()
    const replacement = fixtureClaim()
    const inactive = fixtureClaim()
    const legacy = { ...fixtureClaim(), repositoryId: '702' }
    const claimsToClean = [original, replacement, inactive, legacy].map(
        ({ id }) => id,
    )
    const appId = fixtureSubmission(original).appId + '-notification'
    const secondAppId = appId + '-second'
    const legacyAppId =
        candidateNamespace(legacy.ownerId, legacy.repositoryId) +
        '.legacy-notification'
    const releaseId = '9007199254740997'
    const newerId = '8309'
    const sourceCommit = 'a'.repeat(40)
    let activeClaimId = original.id
    let draft = true
    let prerelease = false
    let tagVisible = false
    const { signal } = new AbortController()
    const process = () => processNextReleaseNotificationService(signal)
    const delivery = {
        registrationId: original.id,
        repositoryId: original.repositoryId,
        repositoryOwnerId: original.ownerId,
        releaseId,
    }
    const receive = (id = releaseId, registrationId = original.id) =>
        acceptReleaseNotificationService({
            ...delivery,
            releaseId: id,
            registrationId,
        })
    const fetchFixture = async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input))
        expect(url.origin).toBe('https://api.github.com')
        const base = `/repos/${repository.full_name}`
        if (url.pathname === base) return Response.json(repository)
        if (url.pathname === `${base}/contents/${pipeline.proofPath}`) {
            return Response.json({
                type: 'file',
                encoding: 'base64',
                content: Buffer.from(
                    repositoryChallenge(activeClaimId),
                ).toString('base64'),
            })
        }
        if (url.pathname === `${base}/releases/${releaseId}`) {
            return new Response(
                `{"id":${releaseId},"tag_name":"v1.2.4","draft":${draft},"prerelease":${prerelease},"published_at":"2026-10-25T02:00:00Z"}`,
            )
        }
        if (url.pathname === `${base}/releases/${newerId}`) {
            return Response.json({
                id: Number(newerId),
                tag_name: 'v1.2.5',
                draft: false,
                prerelease: false,
                published_at: '2026-10-25T02:00:00Z',
            })
        }
        expect([
            `${base}/git/ref/tags/v1.2.4`,
            `${base}/git/ref/tags/v1.2.5`,
        ]).toContain(url.pathname)
        if (!tagVisible) return new Response(null, { status: 404 })
        return Response.json({
            ref: 'refs/tags/' + url.pathname.split('/').at(-1),
            object: { type: 'commit', sha: sourceCommit },
        })
    }
    const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
            Object.assign(fetchFixture, { preconnect: fetch.preconnect }),
        )
    const installation = vi
        .spyOn(githubCredentials, 'candidateInstallationGitHubToken')
        .mockResolvedValue('fixture-installation')

    try {
        await db
            .insert(claims)
            .values([original, replacement, inactive, legacy])
        await publish(original, appId, '1.2.3', 1)
        await publish(legacy, legacyAppId, '1.2.3', 1)
        expect(
            await acceptReleaseNotificationService({
                ...delivery,
                repositoryId: '702',
            }),
        ).toBe(false)
        expect(
            await acceptReleaseNotificationService({
                ...delivery,
                repositoryOwnerId: '799',
            }),
        ).toBe(false)
        expect(await receive(releaseId, inactive.id)).toBe(false)
        expect(await Promise.all([receive(), receive(), receive()])).toEqual([
            true,
            true,
            true,
        ])
        expect(await storedDelivery(releaseId)).toMatchObject({
            discarded: false,
            nextAttemptAt: expect.any(Date),
        })

        await process()
        expect(await storedDelivery(releaseId)).toMatchObject({
            discarded: true,
            nextAttemptAt: null,
        })
        draft = false
        prerelease = true
        expect(await receive()).toBe(true)
        await process()
        expect(await storedDelivery(releaseId)).toMatchObject({
            discarded: true,
            nextAttemptAt: null,
        })
        expect(
            (await readClaim(original.id)).releaseNotificationsEnabledAt,
        ).toBeNull()
        expect((await leaseRegisteredAppForReleasePoll())?.appId).toBe(appId)

        prerelease = false
        expect(await receive()).toBe(true)
        await Promise.all([process(), process()])
        expect(await storedDelivery(releaseId)).toMatchObject({
            discarded: false,
            visibilityMisses: 1,
            nextAttemptAt: expect.any(Date),
        })
        expect(
            (await readClaim(original.id)).releaseNotificationsEnabledAt,
        ).toBeNull()
        tagVisible = true
        await makeDue(releaseId)
        await Promise.all([process(), process()])
        expect(await candidates('1.2.4')).toEqual([
            {
                claimId: original.id,
                release: { id: releaseId, tag: 'v1.2.4', commit: sourceCommit },
            },
        ])
        expect(await storedDelivery(releaseId)).toMatchObject({
            discarded: false,
            nextAttemptAt: null,
        })
        expect(
            (await readClaim(original.id)).releaseNotificationsEnabledAt,
        ).toBeInstanceOf(Date)
        expect(await receive()).toBe(true)
        expect(await storedDelivery(releaseId)).toMatchObject({
            nextAttemptAt: null,
        })
        await db.delete(settings).where(eq(settings.appId, appId))
        expect((await leaseRegisteredAppForReleasePoll())?.appId).toBe(
            legacyAppId,
        )
        expect(await leaseRegisteredAppForReleasePoll()).toBeUndefined()

        expect(await receive(newerId)).toBe(true)
        await process()
        expect(await candidates('1.2.5')).toEqual([])
        expect(await storedDelivery(newerId)).toMatchObject({
            nextAttemptAt: expect.any(Date),
        })
        await db.insert(settings).values({ appId, paused: true })
        await makeDue(newerId)
        const calls = fetchMock.mock.calls.length
        await process()
        expect(fetchMock).toHaveBeenCalledTimes(calls)
        expect(await candidates('1.2.5')).toEqual([])

        await publish(replacement, secondAppId, '1.2.4', 2)
        activeClaimId = replacement.id
        expect(await receive(newerId, replacement.id)).toBe(true)
        expect(await receive(newerId)).toBe(true)
        const events = await db
            .select()
            .from(notifications)
            .where(eq(notifications.repositoryId, original.repositoryId))
        expect(events.map((event) => event.releaseId).toSorted()).toEqual(
            [newerId, releaseId].toSorted(),
        )
        expect(await storedDelivery(newerId)).toMatchObject({
            discarded: false,
            nextAttemptAt: expect.any(Date),
        })
        expect(await storedDelivery(newerId, replacement.id)).toMatchObject({
            discarded: false,
            nextAttemptAt: expect.any(Date),
        })

        await db.delete(settings).where(eq(settings.appId, appId))
        await makeDue(newerId)
        await process()
        expect(await storedDelivery(newerId)).toMatchObject({
            discarded: true,
            nextAttemptAt: null,
        })
        await process()
        expect(await candidates('1.2.5', secondAppId)).toEqual([
            {
                claimId: replacement.id,
                release: { id: newerId, tag: 'v1.2.5', commit: sourceCommit },
            },
        ])
        expect(await storedDelivery(newerId, replacement.id)).toMatchObject({
            discarded: false,
            nextAttemptAt: null,
        })
        expect(
            (await readClaim(replacement.id)).releaseNotificationsEnabledAt,
        ).toBeInstanceOf(Date)

        await db
            .update(submissions)
            .set({ status: 'failed' })
            .where(
                and(
                    eq(submissions.appId, appId),
                    eq(submissions.version, '1.2.4'),
                ),
            )
        await publish(replacement, appId, '1.2.4', 3)
        expect(await receive(newerId)).toBe(false)
        // A new registration can use an existing event without creating a duplicate version.
        expect(await receive(releaseId, replacement.id)).toBe(true)
        await process()
        expect(await storedDelivery(releaseId, replacement.id)).toMatchObject({
            discarded: false,
            nextAttemptAt: null,
        })
        expect(await candidates('1.2.4')).toHaveLength(1)
    } finally {
        fetchMock.mockRestore()
        installation.mockRestore()
        await db
            .delete(notifications)
            .where(
                and(
                    eq(notifications.repositoryId, original.repositoryId),
                    inArray(notifications.releaseId, [releaseId, newerId]),
                ),
            )
        await db
            .delete(settings)
            .where(inArray(settings.appId, [appId, secondAppId, legacyAppId]))
        const removed = await db
            .delete(submissions)
            .where(inArray(submissions.claimId, claimsToClean))
            .returning({ id: submissions.id })
        await db.delete(auditLogs).where(
            inArray(
                sql<string>`${auditLogs.newValues}->>'submissionId'`,
                removed.map(({ id }) => id),
            ),
        )
        await db.delete(claims).where(inArray(claims.id, claimsToClean))
    }

    async function publish(
        claim: typeof original,
        id: string,
        version: string,
        catalogRevision: number,
    ) {
        const baseline = fixtureSubmission(claim)
        const request = { ...baseline.request, appId: id, version }
        const row = {
            ...baseline,
            appId: id,
            version,
            request,
            status: 'published' as const,
        }
        const { receipt: build } = await fixtureCandidate(row, claim)
        await db.insert(submissions).values({
            ...row,
            publication: {
                formatVersion: 1,
                id: row.id,
                approvalId: row.id,
                approvalRevision: 1,
                publishedAt: new Date().toISOString(),
                catalogRevision,
                run: build.candidate.build,
                release: build.candidate.release,
            },
        })
    }

    async function storedDelivery(id: string, claimId = original.id) {
        const [row] = await db
            .select()
            .from(deliveries)
            .where(
                and(
                    eq(deliveries.repositoryId, original.repositoryId),
                    eq(deliveries.releaseId, id),
                    eq(deliveries.claimId, claimId),
                ),
            )
        return row
    }

    function makeDue(id: string) {
        return db
            .update(deliveries)
            .set({ nextAttemptAt: new Date(0) })
            .where(
                and(
                    eq(deliveries.repositoryId, original.repositoryId),
                    eq(deliveries.releaseId, id),
                    eq(deliveries.claimId, original.id),
                ),
            )
    }

    function candidates(version: string, id = appId) {
        return db
            .select({
                claimId: submissions.claimId,
                release: submissions.automaticRelease,
            })
            .from(submissions)
            .where(
                and(
                    eq(submissions.appId, id),
                    eq(submissions.version, version),
                    isNotNull(submissions.automaticRelease),
                ),
            )
    }
}
