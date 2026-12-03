import { and, desc, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { MARKETPLACE_AUTO_UPDATES as updates } from '@/config/submissions.config.ts'
import { db } from '@/db'
import {
    marketplaceAppAutoUpdates as settings,
    marketplaceRepositoryClaims as claims,
    marketplaceSubmissions as submissions,
    users,
} from '@/db/schema.ts'
import type { DatabaseTransaction } from '@/lib/Database/Types/database.types.ts'
import { PermissionDeniedError } from '@/server/Auth/authorization.errors.ts'
import { requireMutationPermissionService } from '@/server/Auth/transaction-authorization.service.ts'
import {
    appNotWithdrawn,
    auditedSubmissionWrite,
    readAppWithdrawal,
    storedSubmissionJson,
    SubmissionConflictError,
} from './submission-store.service.ts'

const published = and(
    eq(submissions.status, 'published'),
    isNotNull(submissions.publication),
)
const revision = sql`(${storedSubmissionJson(submissions.publication)}->>'catalogRevision')::bigint`
const latestPublication = [
    sql`${revision} desc nulls last`,
    desc(submissions.id),
]

export function currentPublishedClaims(
    reader: Pick<typeof db, 'selectDistinctOn'> = db,
) {
    return reader
        .selectDistinctOn([submissions.appId], {
            appId: submissions.appId,
            claimId: submissions.claimId,
            submissionId: submissions.id,
        })
        .from(submissions)
        .where(and(published, appNotWithdrawn(submissions.appId)))
        .orderBy(submissions.appId, ...latestPublication)
        .as('marketplace_current_published_claims')
}

export async function lockAppAutoUpdates(
    tx: DatabaseTransaction,
    appId: string,
) {
    await tx.execute(
        sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${'marketplace:auto-updates:' + appId}, 0))`,
    )
}

export async function currentPublishedSubmission(
    appId: string,
    reader: Pick<typeof db, 'select'> = db,
) {
    const [row] = await reader
        .select()
        .from(submissions)
        .where(and(eq(submissions.appId, appId), published))
        .orderBy(...latestPublication)
        .limit(1)
    return row
}

export async function appAutoUpdatesPaused(
    appId: string,
    reader: Pick<typeof db, 'select'> = db,
) {
    const [state] = await reader
        .select({ paused: settings.paused })
        .from(settings)
        .where(eq(settings.appId, appId))
    return state?.paused ?? false
}

export async function getAppAutoUpdateStatusService(appId: string) {
    if (
        (await readAppWithdrawal(appId)) ||
        !(await currentPublishedSubmission(appId))
    )
        return null
    return { paused: await appAutoUpdatesPaused(appId) }
}

export async function setAppAutoUpdatesPausedService(
    input: { appId: string; paused: boolean },
    actor: string,
) {
    return auditedSubmissionWrite(actor, async (tx) => {
        await requireMutationPermissionService(
            tx,
            actor,
            PERMISSIONS.ADMIN_MARKETPLACE_REVIEW,
        )
        const [user] = await tx
            .select({ accountType: users.accountType })
            .from(users)
            .where(eq(users.id, actor))
        if (user?.accountType !== 'staff') throw new PermissionDeniedError()
        const { appId, paused } = input
        await lockAppAutoUpdates(tx, appId)
        if (
            (await readAppWithdrawal(appId, tx)) ||
            !(await currentPublishedSubmission(appId, tx))
        )
            throw new SubmissionConflictError()
        if ((await appAutoUpdatesPaused(appId, tx)) === paused)
            return { result: { paused } }
        await tx
            .insert(settings)
            .values({ appId, paused })
            .onConflictDoUpdate({
                target: settings.appId,
                set: { paused, nextPollAt: null },
            })
        return {
            result: { paused },
            audit: {
                action: 'marketplace.app.auto_updates_changed',
                newValues: { appId, paused },
            },
        }
    })
}

export async function leaseRegisteredAppForReleasePoll() {
    const now = new Date()
    const current = currentPublishedClaims()
    const [due] = await db
        .select({ appId: current.appId })
        .from(current)
        .innerJoin(claims, eq(claims.id, current.claimId))
        .leftJoin(settings, eq(settings.appId, current.appId))
        .where(
            and(
                isNull(claims.releaseNotificationsEnabledAt),
                or(isNull(settings.paused), eq(settings.paused, false)),
                or(isNull(settings.nextPollAt), lte(settings.nextPollAt, now)),
            ),
        )
        .orderBy(sql`${settings.nextPollAt} asc nulls first`, current.appId)
        .limit(1)
    if (!due) return undefined

    return db.transaction(async (tx) => {
        const { appId } = due
        // Competing workers may select the same app; only one records a lease.
        const [gate] = await tx
            .select({
                locked: sql<boolean>`pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${'marketplace:auto-updates:' + appId}, 0))`,
            })
            .from(sql`(values (1)) as candidate(value)`)
        if (!gate?.locked) return undefined
        if (await readAppWithdrawal(appId, tx)) return undefined
        const [state] = await tx
            .select()
            .from(settings)
            .where(eq(settings.appId, appId))
        if (state?.paused || (state?.nextPollAt && state.nextPollAt > now))
            return undefined
        const baseline = await currentPublishedSubmission(appId, tx)
        if (!baseline) return undefined
        const [claim] = await tx
            .select({ enabledAt: claims.releaseNotificationsEnabledAt })
            .from(claims)
            .where(eq(claims.id, baseline.claimId))
        if (!claim || claim.enabledAt) return undefined
        const nextPollAt = new Date(now.getTime() + updates.releasePollMs)
        await tx
            .insert(settings)
            .values({ appId, nextPollAt })
            .onConflictDoUpdate({ target: settings.appId, set: { nextPollAt } })
        return baseline
    })
}
