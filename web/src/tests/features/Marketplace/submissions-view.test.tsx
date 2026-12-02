import { expect, test, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactNode } from 'react'
import { createTranslator, type Translate } from '@/language/translation.ts'
import DeveloperSubmissions from '@/features/Marketplace/DeveloperSubmissions.tsx'
import OfficialApps from '@/features/Marketplace/OfficialApps.tsx'
import { SubmissionQueue } from '@/features/Marketplace/Components/SubmissionQueue/index.tsx'
import { SubmissionDetails } from '@/features/Marketplace/Components/SubmissionQueue/Components/SubmissionDetails.tsx'
import type { SubmissionMode } from '@/features/Marketplace/Types/components.types.ts'
import type { RowDetailsDialogProps } from '@/shared/Table/Types/row-details-dialog.types.ts'
import type { SubmissionStatus } from '@/lib/Marketplace/Types/submission.types.ts'
import {
    candidateNamespace,
    repositoryChallenge,
} from '@/server/Marketplace/Submissions/ownership.service.ts'
import {
    fixtureCandidate,
    fixtureClaim,
    fixtureSubmission,
} from '@/tests/server/Marketplace/Submissions/submission.fixture.ts'

vi.mock('@/language/useTranslationStore.ts', () => {
    const translate = createTranslator()
    const t: Translate = (key, values) =>
        key === 'submissions.releaseNotifications.setup'
            ? translate(key, values)
            : key
    return { default: () => ({ language: 'en', t }) }
})

vi.mock('@/shared/Table/RowDetailsDialog.tsx', () => ({
    default: ({ title, children, footer }: RowDetailsDialogProps) => (
        <dialog aria-label={title}>
            {children}
            {footer && <footer>{footer}</footer>}
        </dialog>
    ),
}))

const claim = fixtureClaim()
const row = fixtureSubmission(claim)
const { receipt, evidence, bundle } = await fixtureCandidate(row, claim)
const { candidate, report } = receipt

function render(client: QueryClient, component: ReactNode) {
    return renderToStaticMarkup(
        <QueryClientProvider client={client}>{component}</QueryClientProvider>,
    )
}

function queueFixture(
    mode: SubmissionMode,
    status: SubmissionStatus,
    registrationId = mode === 'developer' && status === 'published'
        ? claim.id
        : null,
) {
    const client = new QueryClient()
    const userId = mode === 'review' ? 'reviewer' : claim.submitterId
    const root = ['marketplace-submissions', userId, mode]
    const submission = {
        id: row.id,
        appId: row.appId,
        version: row.version,
        status,
        createdAt: new Date('2026-01-01T12:00:00.000Z'),
    }
    client.setQueryData([...root, 'list', 0], {
        submissions: [submission],
        hasMore: true,
    })
    const detail = {
        id: row.id,
        repository: claim.repository,
        request: row.request,
        status,
        revision: 3,
        validation: { candidate, report, evidence, bundle },
        buildRunId: candidate.build.runId,
        history: [
            {
                revision: 1,
                status,
                at: '2026-01-01T12:00:00.000Z',
                actorId: mode === 'review' ? 'reviewer' : undefined,
                reason: 'Reviewed the exact commit',
                failure: status === 'revoked' ? 'ownershipChanged' : undefined,
            },
        ],
        publication: null,
        registrationId: registrationId ?? undefined,
        revocationPending: status === 'revoked',
    }
    return { client, userId, mode, submission, root, detail }
}

function renderDetails(fixture: ReturnType<typeof queueFixture>) {
    const { client, userId, mode, submission, root, detail } = fixture
    client.setQueryData([...root, 'detail', row.id], detail)
    return render(
        client,
        <SubmissionDetails
            mode={mode}
            userId={userId}
            submission={submission}
            onClose={() => {}}
        />,
    )
}

test('shows the row actions and server page controls without starting a detail query', () => {
    for (const mode of ['review', 'developer'] as const) {
        const { client, root, userId } = queueFixture(mode, 'awaitingReview')
        const html = render(
            client,
            <SubmissionQueue mode={mode} userId={userId} />,
        )

        expect(html).toContain('<table')
        expect(html).toContain('submissions.status.awaitingReview')
        expect(html).toContain('2026-01-01')
        expect(html).toContain('common.actions')
        expect(html).toContain(
            `common.openActions (${row.appId} ${row.version})`,
        )
        expect(html).toContain('disabled="">submissions.previous')
        expect(html).toContain('>submissions.next')
        expect(html).not.toContain('disabled="">submissions.next')
        expect(html).not.toContain('<dialog')
        expect(
            client.getQueryState([...root, 'detail', row.id]),
        ).toBeUndefined()
    }
})

test('lets a reviewer identify and decide on the exact candidate in the dialog', () => {
    const html = renderDetails(queueFixture('review', 'awaitingReview'))
    expect(html).toContain('<dialog')
    expect(html).toContain(`${row.appId} ${row.version}`)
    expect(html).toContain(row.request.commit)
    expect(html).toContain(candidate.id)
    expect(html).toContain(candidate.evidence.report.sha256)
    expect(html).toContain('linux-amd64')
    expect(html).toContain('linux-arm64')
    expect(html).toContain('submissions.check.applianceSmoke')
    expect(html).toContain(candidate.release.packages[0].archive.sha256)
    expect(html).toContain('value="approve"')
    expect(html).toContain('value="reject"')
    const formId = /<form id="([^"]+)"/.exec(html)?.[1]
    if (!formId) throw new Error('Missing reason form')
    const footer = html.match(/<footer>.*?<\/footer>/s)?.[0]
    expect(footer).toContain(`form="${formId}" value="approve"`)
    expect(footer).toContain(`form="${formId}" value="reject"`)
    expect(html).toContain('Reviewed the exact commit')
})

test('shows an app-scoped resume control only to reviewers', () => {
    const review = queueFixture('review', 'published')
    review.client.setQueryData(
        ['marketplace-auto-updates', review.userId, row.appId],
        {
            paused: true,
        },
    )
    const reviewerView = renderDetails(review)
    expect(reviewerView).toContain('submissions.autoUpdates.paused')
    expect(reviewerView).toContain('submissions.autoUpdates.resume')

    const developer = queueFixture('developer', 'published')
    developer.client.setQueryData(
        ['marketplace-auto-updates', developer.userId, row.appId],
        {
            paused: true,
        },
    )
    expect(renderDetails(developer)).not.toContain('submissions.autoUpdates')
})

test('shows a copyable repository registration ID only in published developer details', () => {
    const html = renderDetails(queueFixture('developer', 'published'))
    expect(html).toContain(`>${row.request.claimId}</code>`)
    expect(html).toContain('MARKETPLACE_REGISTRATION_ID')
    expect(html).toMatch(
        /<button type="button"[^>]*>.*?submissions\.releaseNotifications\.copy<\/button>/,
    )

    for (const fixture of [
        queueFixture('developer', 'awaitingReview'),
        queueFixture('developer', 'approved'),
        queueFixture('developer', 'revoked'),
        queueFixture('developer', 'published', null),
        queueFixture('review', 'published'),
    ]) {
        const hidden = renderDetails(fixture)
        expect(hidden).not.toContain('submissions.releaseNotifications.copy')
        expect(hidden).not.toContain('MARKETPLACE_REGISTRATION_ID')
    }
})

test('shows the ownership challenge, version fields and withdrawal for a developer', () => {
    const fixture = queueFixture('developer', 'awaitingReview')
    const { client, userId } = fixture
    client.setQueryData(['marketplace-claims', userId], {
        buildsEnabled: true,
        claims: [
            {
                id: claim.id,
                repository: claim.repository,
                namespace: candidateNamespace(
                    claim.ownerId,
                    claim.repositoryId,
                ),
                challenge: repositoryChallenge(claim.id),
                path: '.github/marketplace-publisher.txt',
                official: true,
            },
        ],
    })
    const html = render(client, <DeveloperSubmissions userId={userId} />)
    expect(html).toContain(repositoryChallenge(claim.id))
    const commit = html.match(
        /<label\s[^>]*\bfor="([^"]+)"[^>]*>submissions\.commit<\/label>/,
    )?.[1]
    expect(commit).toBeDefined()
    const commitInput = html
        .match(/<input\b[^>]*>/g)
        ?.find((input) => input.includes(`id="${commit}"`))
    expect(commitInput).toBeDefined()
    expect(commitInput).not.toMatch(/\smaxlength=/i)
    expect(html).toContain('submissions.configSchema')
    expect(html).toContain('submissions.submit')
    expect(html).toContain('submissions.steps.proofTitle')
    expect(html).toContain('submissions.releaseNotifications.location')
    expect(html).not.toContain('submissions.releaseNotifications.copy')
    expect(html).toContain('submissions.steps.versionTitle')
    expect(html).toContain('submissions.steps.storeTitle')
    expect(html).not.toContain('submissions.steps.versionLocked')
    expect(html).not.toContain('value="withdraw"')
    const details = renderDetails(fixture)
    expect(details).toContain('value="withdraw"')
    expect(details).not.toContain('value="approve"')
})

test('distinguishes approvals and signed revocations in the history', () => {
    const approval = renderDetails(queueFixture('review', 'approved'))
    expect(approval).toContain('submissions.approvedPending')
    expect(approval).toContain('value="revoke"')
    const revocation = renderDetails(queueFixture('review', 'revoked'))
    expect(revocation).toContain('submissions.revocationPending')
    expect(revocation).toContain('submissions.failure.ownershipChanged')
    expect(revocation).not.toContain('value="approve"')
})

test('shows official app assignments and their own controls', () => {
    const client = new QueryClient()
    client.setQueryData(
        ['marketplace-official-apps', 'namespace-staff'],
        [
            { appId: 'rentnerproxy.fixture', claimId: claim.id, revision: 2 },
            { appId: 'rentnerproxy.former', claimId: null, revision: 2 },
        ],
    )
    const html = render(client, <OfficialApps userId="namespace-staff" />)
    expect(html).toContain('rentnerproxy.fixture')
    expect(html).toContain(claim.id)
    expect(html).toContain('submissions.noAssignment')
    expect(html).toContain('submissions.removeAssignment')
})

test('locks the version step until a proven repository is selected', () => {
    const { client, userId } = queueFixture('developer', 'awaitingReview')
    client.setQueryData(['marketplace-claims', userId], {
        buildsEnabled: true,
        claims: [],
    })
    const html = render(client, <DeveloperSubmissions userId={userId} />)
    expect(html).toContain('submissions.steps.versionLocked')
    expect(html).not.toContain('submissions.commit')
})
