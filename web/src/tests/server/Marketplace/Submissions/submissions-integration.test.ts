import { afterAll, beforeAll, expect, test, vi } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq, inArray } from 'drizzle-orm'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import * as schema from '@/db/schema.ts'
import {
    fixtureCandidate,
    fixtureClaim,
    fixtureSubmission,
} from './submission.fixture.ts'

const client = new PGlite()
const db = drizzle(client, { schema })
vi.mock('@/db', () => ({ db }))
let onBarrierExit = () => {}
const barrier = vi.fn(async (work: () => Promise<void>) => {
    await work()
    onBarrierExit()
})
vi.mock('@/server/Storage/storage-mutation-barrier.service.ts', () => ({
    RestoreInProgressError: class extends Error {},
    withSharedStorageMutationBarrier: barrier,
}))

const { exerciseSubmissionLifecycle } =
    await import('./submission-lifecycle.fixture.ts')
const { exerciseReleaseNotificationLifecycle } =
    await import('./release-notification-lifecycle.fixture.ts')
const { exerciseWithdrawalDispatch } =
    await import('./withdrawal-dispatch.fixture.ts')

beforeAll(async () => {
    await migrate(db, { migrationsFolder: './web/drizzle' })
})

afterAll(async () => {
    await client.close()
})

test(
    'recovers candidate validation and authorizes exact publication on a migrated PostgreSQL schema',
    exerciseSubmissionLifecycle,
)

test('exposes a developer registration ID only while its published claim is active', async () => {
    const { submissionDetailService } =
        await import('@/server/Marketplace/Submissions/submission-detail.service.ts')
    const active = fixtureClaim()
    const previous = {
        ...fixtureClaim(undefined, active.submitterId),
        repository: 'developer/previous-app',
    }
    const appId = 'rentnerproxy.registration-' + crypto.randomUUID()
    const base = fixtureSubmission(active)
    const { receipt } = await fixtureCandidate(base, active)
    const published = [previous, active, active].map((claim, index) => {
        const row = fixtureSubmission(claim)
        row.appId = appId
        row.version = `1.2.${index + 1}`
        row.request.appId = appId
        row.request.version = row.version
        row.status = 'published'
        row.publication = {
            formatVersion: 1,
            id: row.id,
            approvalId: crypto.randomUUID(),
            approvalRevision: 1,
            publishedAt: new Date().toISOString(),
            catalogRevision: index + 10,
            run: receipt.candidate.build,
            release: receipt.candidate.release,
        }
        return row
    })
    await db
        .insert(schema.marketplaceRepositoryClaims)
        .values([previous, active])
    try {
        await db.insert(schema.marketplaceSubmissions).values(published)
        const [oldRegistration, sameRegistration, current] = published
        const [oldDetail, sameDetail, currentDetail, reviewDetail] =
            await Promise.all([
                submissionDetailService(oldRegistration.id, active.submitterId),
                submissionDetailService(
                    sameRegistration.id,
                    active.submitterId,
                ),
                submissionDetailService(current.id, active.submitterId),
                submissionDetailService(current.id),
            ])
        expect(oldDetail.registrationId).toBeUndefined()
        expect(sameDetail.registrationId).toBe(active.id)
        expect(currentDetail.registrationId).toBe(active.id)
        expect(reviewDetail.registrationId).toBeUndefined()
    } finally {
        await db
            .delete(schema.marketplaceSubmissions)
            .where(eq(schema.marketplaceSubmissions.appId, appId))
        await db
            .delete(schema.marketplaceRepositoryClaims)
            .where(
                inArray(schema.marketplaceRepositoryClaims.id, [
                    previous.id,
                    active.id,
                ]),
            )
    }
})

test(
    'deduplicates and retries release notifications before switching the verified registration off polling',
    exerciseReleaseNotificationLifecycle,
)

test(
    'coalesces withdrawal publication dispatches and retries until confirmation',
    exerciseWithdrawalDispatch,
)

test('times out a submitted build when the GitHub App key is unavailable', async () => {
    const { reconcileNextSubmissionService } =
        await import('@/server/Marketplace/Submissions/validation.worker.ts')
    const claim = fixtureClaim()
    const submission = {
        ...fixtureSubmission(claim),
        status: 'submitted' as const,
        dispatchRequestedAt: null,
        createdAt: new Date(Date.now() - pipeline.buildTimeoutMs),
        nextCheckAt: new Date(0),
    }
    const app = {
        MARKETPLACE_CANDIDATE_GITHUB_APP_CLIENT_ID: 'fixture-builder',
        MARKETPLACE_CANDIDATE_GITHUB_APP_INSTALLATION_ID: '123',
        MARKETPLACE_CANDIDATE_GITHUB_APP_PRIVATE_KEY_FILE: join(
            tmpdir(),
            `missing-candidate-builder-${crypto.randomUUID()}.pem`,
        ),
    }
    const previous = Object.keys(app).map(
        (key) => [key, process.env[key]] as const,
    )
    await db.insert(schema.marketplaceRepositoryClaims).values(claim)
    await db.insert(schema.marketplaceSubmissions).values(submission)
    try {
        Object.assign(process.env, app)
        await reconcileNextSubmissionService()
        const [row] = await db
            .select()
            .from(schema.marketplaceSubmissions)
            .where(eq(schema.marketplaceSubmissions.id, submission.id))
        expect(row).toMatchObject({ status: 'failed', nextCheckAt: null })
        expect(row.history.at(-1)).toMatchObject({ failure: 'buildTimedOut' })
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        await db
            .delete(schema.marketplaceSubmissions)
            .where(eq(schema.marketplaceSubmissions.id, submission.id))
        await db
            .delete(schema.marketplaceRepositoryClaims)
            .where(eq(schema.marketplaceRepositoryClaims.id, claim.id))
    }
})

test('rechecks restore quiescence inside the shared barrier before leasing work', async () => {
    const { runCandidateValidationWorker } =
        await import('@/server/Marketplace/Submissions/validation.worker.ts')
    const claim = fixtureClaim()
    const submission = {
        ...fixtureSubmission(claim),
        status: 'submitted' as const,
        dispatchRequestedAt: null,
    }
    await db.insert(schema.marketplaceRepositoryClaims).values(claim)
    await db.insert(schema.marketplaceSubmissions).values(submission)

    const controller = new AbortController()
    onBarrierExit = () => controller.abort()
    const restore = vi.fn(async () => true).mockResolvedValueOnce(false)
    const previousToken = process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
    process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = 'fixture-actions-token'
    try {
        await runCandidateValidationWorker(controller.signal, restore)
        expect(barrier).toHaveBeenCalledTimes(1)
        expect(restore).toHaveBeenCalledTimes(2)
        const [row] = await db
            .select()
            .from(schema.marketplaceSubmissions)
            .where(eq(schema.marketplaceSubmissions.id, submission.id))
        expect(row).toMatchObject({
            status: 'submitted',
            nextCheckAt: submission.nextCheckAt,
            dispatchRequestedAt: null,
        })
    } finally {
        if (previousToken === undefined)
            delete process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN
        else process.env.MARKETPLACE_CANDIDATE_GITHUB_TOKEN = previousToken
        await db
            .delete(schema.marketplaceSubmissions)
            .where(eq(schema.marketplaceSubmissions.id, submission.id))
        await db
            .delete(schema.marketplaceRepositoryClaims)
            .where(eq(schema.marketplaceRepositoryClaims.id, claim.id))
    }
})
