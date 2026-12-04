import { sql } from 'drizzle-orm'
import {
    bigint,
    check,
    boolean,
    customType,
    foreignKey,
    index,
    integer,
    primaryKey,
    timestamp,
    uniqueIndex,
    uuid,
    varchar,
} from 'drizzle-orm/pg-core'
import type { Publication } from '@rentnerproxy/app-contracts'
import type {
    AutomaticApproval,
    AutomaticRelease,
    PublicationRun,
    SubmissionApproval,
    SubmissionEvent,
    SubmissionInput,
    SubmissionStatus,
    ValidatedSubmission,
} from '@/lib/Marketplace/Types/submission.types.ts'
import { appSchema } from './base.ts'

const submissionJsonb = customType<{ data: unknown; driverData: unknown }>({
    dataType: () => 'jsonb',
    // Bind JSON as text so Bun SQL sends the already serialized value unchanged.
    toDriver: (value) => sql`${JSON.stringify(value)}::text::jsonb`,
    fromDriver(value) {
        if (typeof value !== 'string') return value
        try {
            const decoded: unknown = JSON.parse(value)
            return decoded
        } catch {
            return value
        }
    },
})

export const marketplaceRepositoryClaims = appSchema.table(
    'marketplace_repository_claims',
    {
        id: uuid('id').primaryKey(),
        submitterId: uuid('submitter_id').notNull(),
        repository: varchar('repository', { length: 140 }).notNull(),
        repositoryId: varchar('repository_id', { length: 20 }).notNull(),
        ownerId: varchar('owner_id', { length: 20 }).notNull(),
        releaseNotificationsEnabledAt: timestamp(
            'release_notifications_enabled_at',
            { withTimezone: true },
        ),
        createdAt: timestamp('created_at', { withTimezone: true })
            .defaultNow()
            .notNull(),
    },
    (table) => [
        uniqueIndex('marketplace_repository_claim_identity_idx').on(
            table.submitterId,
            table.repositoryId,
            table.ownerId,
            table.repository,
        ),
    ],
)

export const marketplaceReleaseNotifications = appSchema.table(
    'marketplace_release_notifications',
    {
        repositoryId: varchar('repository_id', { length: 20 }).notNull(),
        releaseId: varchar('release_id', { length: 20 }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.repositoryId, table.releaseId] })],
)

export const marketplaceReleaseDeliveries = appSchema.table(
    'marketplace_release_deliveries',
    {
        repositoryId: varchar('repository_id', { length: 20 }).notNull(),
        releaseId: varchar('release_id', { length: 20 }).notNull(),
        claimId: uuid('claim_id')
            .notNull()
            .references(() => marketplaceRepositoryClaims.id),
        nextAttemptAt: timestamp('next_attempt_at', {
            withTimezone: true,
        }).defaultNow(),
        discarded: boolean('discarded').default(false).notNull(),
        visibilityMisses: integer('visibility_misses').default(0).notNull(),
    },
    (table) => [
        primaryKey({
            name: 'marketplace_release_delivery_identity_pk',
            columns: [table.repositoryId, table.releaseId, table.claimId],
        }),
        foreignKey({
            name: 'marketplace_release_delivery_receipt_fk',
            columns: [table.repositoryId, table.releaseId],
            foreignColumns: [
                marketplaceReleaseNotifications.repositoryId,
                marketplaceReleaseNotifications.releaseId,
            ],
        }).onDelete('cascade'),
        index('marketplace_release_delivery_due_idx')
            .on(table.nextAttemptAt)
            .where(sql`${table.nextAttemptAt} is not null`),
    ],
)

export const marketplaceOfficialApps = appSchema.table(
    'marketplace_official_apps',
    {
        appId: varchar('app_id', { length: 97 }).primaryKey(),
        claimId: uuid('claim_id').references(
            () => marketplaceRepositoryClaims.id,
        ),
        revision: integer('revision').notNull(),
    },
)

export const marketplacePublisherReceipts = appSchema.table(
    'marketplace_publisher_receipts',
    {
        digest: varchar('digest', { length: 64 }).primaryKey(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        index('marketplace_publisher_receipt_expiry_idx').on(table.expiresAt),
    ],
)

export const marketplaceAppAutoUpdates = appSchema.table(
    'marketplace_app_auto_updates',
    {
        appId: varchar('app_id', { length: 97 }).primaryKey(),
        paused: boolean('paused').default(false).notNull(),
        nextPollAt: timestamp('next_poll_at', { withTimezone: true }),
    },
)

export const marketplaceAppWithdrawals = appSchema.table(
    'marketplace_app_withdrawals',
    {
        appId: varchar('app_id', { length: 97 }).primaryKey(),
        claimId: uuid('claim_id')
            .notNull()
            .references(() => marketplaceRepositoryClaims.id),
        requestedAt: timestamp('requested_at', {
            withTimezone: true,
        }).notNull(),
        catalogRevision: bigint('catalog_revision', { mode: 'number' }),
        publicationDispatchAt: timestamp('publication_dispatch_at', {
            withTimezone: true,
        }),
        publicationRetryAfter: timestamp('publication_retry_after', {
            withTimezone: true,
        }),
    },
    (table) => [
        index('marketplace_app_withdrawal_pending_idx')
            .on(table.requestedAt, table.appId)
            .where(sql`${table.catalogRevision} is null`),
        index('marketplace_app_withdrawal_dispatch_idx')
            .on(table.publicationDispatchAt)
            .where(sql`${table.publicationDispatchAt} is not null`),
        index('marketplace_app_withdrawal_retry_after_idx')
            .on(table.publicationRetryAfter)
            .where(sql`${table.publicationRetryAfter} is not null`),
    ],
)

export const marketplaceSubmissions = appSchema.table(
    'marketplace_submissions',
    {
        id: uuid('id').primaryKey(),
        submitterId: uuid('submitter_id').notNull(),
        claimId: uuid('claim_id')
            .notNull()
            .references(() => marketplaceRepositoryClaims.id),
        namespaceRevision: integer('namespace_revision'),
        appId: varchar('app_id', { length: 97 }).notNull(),
        version: varchar('version', { length: 64 }).notNull(),
        request: submissionJsonb('request').$type<SubmissionInput>().notNull(),
        status: varchar('status', { length: 24 })
            .$type<SubmissionStatus>()
            .notNull(),
        revision: integer('revision').notNull(),
        history: submissionJsonb('history')
            .$type<SubmissionEvent[]>()
            .notNull(),
        createdAt: timestamp('created_at', { withTimezone: true })
            .defaultNow()
            .notNull(),
        nextCheckAt: timestamp('next_check_at', { withTimezone: true }),
        dispatchRequestedAt: timestamp('dispatch_requested_at', {
            withTimezone: true,
        }),
        buildKey: uuid('build_key').notNull(),
        buildRunId: varchar('build_run_id', { length: 20 }),
        validation: submissionJsonb('validation').$type<ValidatedSubmission>(),
        approval: submissionJsonb('approval').$type<SubmissionApproval>(),
        publicationRun:
            submissionJsonb('publication_run').$type<PublicationRun>(),
        publication: submissionJsonb('publication').$type<Publication>(),
        publicationRetryAt: timestamp('publication_retry_at', {
            withTimezone: true,
        }),
        automaticRelease:
            submissionJsonb('automatic_release').$type<AutomaticRelease>(),
        automaticApproval:
            submissionJsonb('automatic_approval').$type<AutomaticApproval>(),
        publicationDispatchAt: timestamp('publication_dispatch_at', {
            withTimezone: true,
        }),
    },
    (table) => [
        check(
            'marketplace_submission_status_check',
            sql`${table.status} in (
            'submitted', 'validating', 'awaitingReview', 'approved', 'publishing',
            'published', 'rejected', 'failed', 'withdrawn', 'revoked'
        )`,
        ),
        uniqueIndex('marketplace_submission_active_version_idx').on(
            table.appId,
            table.version,
        ).where(sql`${table.status} in (
                'submitted', 'validating', 'awaitingReview', 'approved',
                'publishing', 'published', 'revoked'
            ) or ${table.publicationRun} is not null`),
        uniqueIndex('marketplace_submission_build_run_idx').on(
            table.buildRunId,
        ),
        uniqueIndex('marketplace_submission_build_key_idx').on(table.buildKey),
        index('marketplace_submission_due_idx')
            .on(table.nextCheckAt)
            .where(sql`${table.nextCheckAt} is not null`),
        index('marketplace_submission_owner_idx').on(
            table.submitterId,
            table.createdAt,
        ),
        index('marketplace_submission_history_idx').on(table.createdAt),
        uniqueIndex('marketplace_submission_automatic_release_idx')
            .on(
                table.appId,
                table.claimId,
                sql`(${table.automaticRelease}->>'id')`,
            )
            .where(sql`${table.automaticRelease} is not null`),
        index('marketplace_submission_registered_app_idx')
            .on(table.appId, table.claimId)
            .where(
                sql`${table.status} = 'published' and ${table.publication} is not null`,
            ),
        index('marketplace_submission_publication_dispatch_idx')
            .on(table.publicationDispatchAt)
            .where(
                sql`${table.status} = 'approved' and ${table.publicationDispatchAt} is not null`,
            ),
    ],
)
