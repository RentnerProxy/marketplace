import { test } from 'bun:test'
import { exerciseAppWithdrawalLifecycle } from './app-withdrawal-lifecycle.fixture.ts'
import { exerciseReleaseNotificationLifecycle } from './release-notification-lifecycle.fixture.ts'
import { exerciseSubmissionLifecycle } from './submission-lifecycle.fixture.ts'
import { exerciseWithdrawalDispatch } from './withdrawal-dispatch.fixture.ts'

test(
    'persists the app submission lifecycle through concurrent PostgreSQL connections',
    exerciseSubmissionLifecycle,
)

test(
    'persists release notification leases and registration changes across PostgreSQL connections',
    exerciseReleaseNotificationLifecycle,
)

test(
    'withdraws a published app without changing its signed releases or other registrations',
    exerciseAppWithdrawalLifecycle,
)

test(
    'coalesces withdrawal publication dispatches across PostgreSQL connections',
    exerciseWithdrawalDispatch,
)
