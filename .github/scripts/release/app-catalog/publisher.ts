import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import type { Catalog } from '@rentnerproxy/app-contracts'
import {
    automaticCatalogApprovalActorId,
    catalogPublicationQueueLimit,
    catalogPublicationRefusalStatus,
    type catalogPublicationQueue,
    type catalogPublicationWork,
    type publicationHandoff,
} from '../../../../web/src/lib/Marketplace/catalogPublication.ts'
import {
    findCatalogAppWithdrawal,
    maintainerWithdrawalVersion,
    withCatalogWithdrawal,
    type CatalogWithdrawalRequest,
} from '../../../../web/src/lib/Marketplace/catalogWithdrawal.ts'
import { runAppPipeline } from '../../native-tools.ts'
import type { CatalogCore, TrustedCatalog } from './catalog-core.ts'
import type { createDistribution } from './distribution.ts'
import {
    PublicationResponseError,
    type marketplacePublisher,
} from './marketplace.ts'

type QueueItem = z.output<typeof catalogPublicationQueue>['items'][number]
type Work = z.output<typeof catalogPublicationWork>
type Handoff = z.output<typeof publicationHandoff>
type Distribution = ReturnType<typeof createDistribution>
type Marketplace = ReturnType<typeof marketplacePublisher>
type Identity = Pick<QueueItem, 'submissionId' | 'approvalRevision'>
type PriorRun = Pick<NonNullable<Work['run']>, 'runId' | 'attempt'>
type ObservedWork = { revision: number; run: PriorRun | null }
type ObserveWork = (work: ObservedWork) => void
type CatalogReadOptions = Parameters<CatalogCore['read']>[2]

interface PublisherOptions {
    distribution: Distribution
    marketplace: Marketplace
    run: PriorRun
    root: Buffer
    core: CatalogCore
    withBundle: <T>(
        handoff: Handoff,
        use: (files: ReadonlyMap<string, string>) => Promise<T>,
    ) => Promise<T>
}

type PublicationAction =
    'idle' | 'publish' | 'revoke' | 'revokePrior' | 'recordPrior' | 'inspect'
type RecoveryAction = 'revoke' | 'discardDraft' | 'reset' | 'publish'

function matchesRun(candidate: PriorRun | null, current: PriorRun) {
    return (
        candidate?.runId === current.runId &&
        candidate.attempt === current.attempt
    )
}

async function isNoLongerQueued(
    marketplace: Marketplace,
    error: unknown,
    identity: Identity,
    observed: ObservedWork,
    run: PriorRun,
) {
    if (!(error instanceof PublicationResponseError)) return false
    if (error.status === 409) return true
    if (error.status !== catalogPublicationRefusalStatus) return false

    try {
        const { items } = await marketplace({ operation: 'queue' })
        const item = items.find(
            ({ submissionId }) => submissionId === identity.submissionId,
        )
        // A missing item in a full page may still be queued on the server.
        if (!item) return items.length < catalogPublicationQueueLimit
        if (item.approvalRevision !== identity.approvalRevision) return true
        if (item.revision === observed.revision) return false

        const claimedByCurrentRun =
            item.kind === 'recover' &&
            item.revision === observed.revision + 1 &&
            matchesRun(item.run, run) &&
            !matchesRun(observed.run, run)
        return !claimedByCurrentRun
    } catch {
        return false
    }
}

export async function loadDistributionCatalog(
    core: CatalogCore,
    distribution: Distribution,
    root: Buffer,
    head: string,
    options?: CatalogReadOptions,
) {
    return core.read(
        (path, maxBytes) => distribution.readAt(head, path, maxBytes),
        root,
        options,
    )
}

export async function refreshDistributionCatalog(
    core: CatalogCore,
    distribution: Distribution,
    root: Buffer,
) {
    const head = await distribution.head()
    const trusted = await loadDistributionCatalog(
        core,
        distribution,
        root,
        head,
        {
            allowExpiredRoles: true,
        },
    )
    const files = await core.renew(trusted)
    if (files.size) {
        await promoteVerifiedMetadata(
            core,
            distribution,
            root,
            head,
            trusted,
            files,
        )
    }
    return trusted.targetsDue
}

export async function maintainDistributionCatalog(
    core: CatalogCore,
    distribution: Distribution,
    root: Buffer,
    nextRoot?: Buffer,
) {
    const head = await distribution.head()
    const trusted = await loadDistributionCatalog(
        core,
        distribution,
        root,
        head,
        {
            allowExpiredRoles: true,
            nextRoot,
        },
    )
    const files = await core.maintain(trusted, {
        nextRoot,
    })
    if (!files.size) return
    await promoteVerifiedMetadata(
        core,
        distribution,
        root,
        head,
        trusted,
        files,
    )
}

async function promoteVerifiedMetadata(
    core: CatalogCore,
    distribution: Distribution,
    root: Buffer,
    head: string,
    trusted: TrustedCatalog,
    files: ReadonlyMap<string, Buffer>,
) {
    const verified = await core.read(
        (path, maxBytes) =>
            Promise.resolve(
                files.get(path) ?? distribution.readAt(head, path, maxBytes),
            ),
        root,
    )
    if (!isDeepStrictEqual(verified.catalog, trusted.catalog))
        throw new Error('Metadata renewal changed the catalog contents')
    const updatedHead = await distribution.promote(head, files)
    await loadDistributionCatalog(core, distribution, root, updatedHead)
}

export async function publishCatalogQueue(options: PublisherOptions) {
    const { distribution, marketplace, run, root, core } = options
    const { items, withdrawals } = await marketplace({ operation: 'queue' })
    const deadline = Date.now() + 12 * 60_000
    const failures: unknown[] = []
    for (const withdrawal of withdrawals ?? []) {
        if (Date.now() >= deadline) break
        try {
            // oxlint-disable-next-line no-await-in-loop -- Keep each catalog promotion ordered.
            await publishWithdrawal(withdrawal)
        } catch (error) {
            failures.push(error)
        }
    }
    for (const item of items) {
        // Process from the newest persisted catalog in serial order.
        if (Date.now() >= deadline) break
        const { submissionId, approvalRevision } = item
        const identity = { submissionId, approvalRevision }
        let observed: ObservedWork = item
        try {
            // oxlint-disable-next-line no-await-in-loop
            await processItem(identity, (work) => {
                observed = work
            })
        } catch (error) {
            // A stop or another state transition can win before authorization.
            // oxlint-disable-next-line no-await-in-loop -- Keep decisions ordered with the queue.
            const noLongerQueued = await isNoLongerQueued(
                marketplace,
                error,
                identity,
                observed,
                run,
            )
            if (noLongerQueued) continue
            failures.push(error)
            try {
                // oxlint-disable-next-line no-await-in-loop
                await marketplace({
                    operation: 'defer',
                    ...identity,
                    revision: observed.revision,
                })
            } catch (deferError) {
                // oxlint-disable-next-line no-await-in-loop -- Recheck only this item's state.
                const deferNoLongerQueued = await isNoLongerQueued(
                    marketplace,
                    deferError,
                    identity,
                    observed,
                    run,
                )
                if (!deferNoLongerQueued) failures.push(deferError)
            }
        }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1)
        throw new AggregateError(
            failures,
            `${failures.length} catalog queue items failed`,
        )

    async function getWork(identity: Identity, observe: ObserveWork) {
        const work = await marketplace({ operation: 'get', ...identity })
        if (
            work.approval.id !== identity.submissionId ||
            work.approval.revision !== identity.approvalRevision
        )
            throw new Error('Marketplace returned a different approval')
        observe({ revision: work.revision, run: work.run })
        return work
    }

    async function publishWithdrawal(withdrawal: CatalogWithdrawalRequest) {
        const head = await distribution.head()
        const trusted = await loadDistributionCatalog(
            core,
            distribution,
            root,
            head,
        )
        const next = withCatalogWithdrawal(trusted.catalog, withdrawal)
        const verified =
            next === trusted.catalog
                ? trusted
                : (await promote(next, head, await core.update(trusted, next)))
                      .verified
        const signed = findCatalogAppWithdrawal(
            verified.catalog,
            withdrawal.appId,
        )
        if (signed?.revokedAt !== withdrawal.requestedAt)
            throw new Error(
                'Verified catalog differs from the app withdrawal request',
            )
        await marketplace({
            operation: 'confirmWithdrawal',
            ...withdrawal,
            catalogRevision: verified.catalog.revision,
        })
    }

    async function processItem(identity: Identity, observe: ObserveWork) {
        const work = await getWork(identity, observe)
        const head = await distribution.head()
        const trusted = await loadDistributionCatalog(
            core,
            distribution,
            root,
            head,
        )
        const release = work.approval.candidate.release
        if (work.stoppedByAppWithdrawal) {
            await reconcileAppWithdrawal(identity, work, trusted, head, observe)
            return
        }
        const action = await runAppPipeline<PublicationAction>(
            'publication-plan',
            { catalog: trusted.catalog, work },
        )
        if (action === 'idle') return
        if (action === 'publish') {
            await publish(identity, work, trusted, head, observe)
            return
        }
        if (action === 'revoke') {
            await revoke(identity, work, trusted, head)
            return
        }
        if (!work.run) throw new Error('Catalog action requires a prior run')
        const previousRun = { runId: work.run.runId, attempt: work.run.attempt }
        if (action === 'revokePrior') {
            await revoke(identity, work, trusted, head, previousRun)
            return
        }
        if (action === 'recordPrior') {
            await distribution.verifyRelease(release)
            await recordPublication(
                identity,
                release,
                trusted,
                head,
                observe,
                previousRun,
            )
            return
        }
        const releaseState = await distribution.inspectRelease(release)
        const recovery = await runAppPipeline<RecoveryAction>(
            'publication-recovery',
            { state: releaseState, stopped: work.revocation !== null },
        )
        if (recovery === 'revoke') {
            await revoke(identity, work, trusted, head, previousRun)
            return
        }
        if (recovery === 'discardDraft') {
            await distribution.discardUnpublishedDraft(release, async () => {
                await marketplace({
                    operation: 'authorizeDraftCleanup',
                    ...identity,
                    previousRun,
                })
            })
        }
        if (recovery === 'discardDraft' || recovery === 'reset') {
            await marketplace({
                operation: 'neverPromoted',
                ...identity,
                previousRun,
            })
            return
        }
        if (releaseState === 'absent')
            throw new Error('Catalog recovery requires an existing release')
        await publish(identity, work, trusted, head, observe, {
            previousRun,
            releaseState,
        })
    }

    async function reconcileAppWithdrawal(
        identity: Identity,
        work: Work,
        trusted: TrustedCatalog,
        head: string,
        observe: ObserveWork,
    ) {
        if (!work.run)
            throw new Error('Stopped publication requires a prior run')
        const previousRun = { runId: work.run.runId, attempt: work.run.attempt }
        const release = work.approval.candidate.release
        const listed = trusted.catalog.releases.find(
            (entry) =>
                entry.appId === release.appId &&
                entry.version === release.version,
        )
        if (listed) {
            if (!isDeepStrictEqual(listed, release))
                throw new Error(
                    'Stopped publication differs from its signed release',
                )
            await distribution.verifyRelease(release)
            await recordPublication(
                identity,
                release,
                trusted,
                head,
                observe,
                previousRun,
            )
            return
        }
        if ((await distribution.inspectRelease(release)) === 'draft') {
            await distribution.discardUnpublishedDraft(release, async () => {
                await marketplace({
                    operation: 'authorizeDraftCleanup',
                    ...identity,
                    previousRun,
                })
            })
        }
        await marketplace({
            operation: 'neverPromoted',
            ...identity,
            previousRun,
        })
    }

    async function publish(
        identity: Identity,
        work: Work,
        trusted: TrustedCatalog,
        head: string,
        observe: ObserveWork,
        recovery?: {
            previousRun: PriorRun
            releaseState: 'draft' | 'published'
        },
    ) {
        const { approval, bundle, evidence } = work
        const { release } = approval.candidate
        if (
            release.version === maintainerWithdrawalVersion ||
            findCatalogAppWithdrawal(trusted.catalog, release.appId)
        )
            throw new Error(
                'Catalog publication is unavailable for this release',
            )
        const handoff = { approval, bundle, evidence }
        const automatic = approval.actorId === automaticCatalogApprovalActorId
        const automaticRightsVerified =
            automatic &&
            (await eligibleAutomaticUpdate(trusted.catalog, release))

        async function authorize() {
            const { revision, ...current } = await marketplace({
                operation: 'authorize',
                ...identity,
                previousRun: recovery?.previousRun,
                ...(automaticRightsVerified && {
                    automaticRightsVerified: true as const,
                }),
            })
            if (!isDeepStrictEqual(current, handoff))
                throw new Error(
                    'Publication authorization no longer matches the candidate',
                )
            observe({ revision, run })
        }
        if (automatic && !automaticRightsVerified) {
            // Return the item to staff before signing or writing distribution data.
            await authorize()
            throw new Error(
                'Automatic publication requires a verified eligible baseline',
            )
        }
        const next = await runAppPipeline<Catalog>('publication-publish', {
            catalog: trusted.catalog,
            release,
        })
        // Check signability before committing to an immutable release.
        const files = await core.update(trusted, next)

        if (recovery?.releaseState === 'published') {
            await distribution.verifyRelease(release)
        } else {
            await options.withBundle(handoff, async (assets) => {
                await authorize()
                await distribution.ensureRelease(release, assets, authorize)
            })
        }
        const promoted = await promote(next, head, files, authorize)
        await recordPublication(
            identity,
            release,
            promoted.verified,
            promoted.head,
            observe,
        )
    }

    async function recordPublication(
        identity: Identity,
        release: Catalog['releases'][number],
        verified: TrustedCatalog,
        head: string,
        observe: ObserveWork,
        previousRun?: PriorRun,
    ) {
        const outcome = await marketplace({
            operation: 'published',
            ...identity,
            previousRun,
            catalogRevision: verified.catalog.revision,
            publishedAt: new Date().toISOString(),
            release,
        })
        if (outcome.status === 'revoked') {
            const stopped = await getWork(identity, observe)
            await revoke(identity, stopped, verified, head)
        }
    }

    async function promote(
        next: Catalog,
        head: string,
        files: ReadonlyMap<string, Buffer>,
        authorize?: () => Promise<void>,
    ) {
        if (!files.size)
            throw new Error('Catalog change produced no signed metadata')
        const newHead = await distribution.promote(head, files, authorize)
        const verified = await loadDistributionCatalog(
            core,
            distribution,
            root,
            newHead,
        )
        if (!isDeepStrictEqual(verified.catalog, next))
            throw new Error('Public catalog differs from the signed update')
        return { verified, head: newHead }
    }

    async function revoke(
        identity: Identity,
        work: Work,
        trusted: TrustedCatalog,
        head: string,
        previousRun?: PriorRun,
    ) {
        const next = await runAppPipeline<Catalog | null>('publication-stop', {
            catalog: trusted.catalog,
            work,
            previousRun: previousRun !== undefined,
        })
        const { revocation } = work
        if (!revocation)
            throw new Error('Revocation has no matching publication and stop')
        let verified = trusted
        if (next) {
            const files = await core.update(trusted, next)
            verified = (await promote(next, head, files)).verified
        }
        await marketplace({
            operation: 'confirmRevocation',
            ...identity,
            previousRun,
            catalogRevision: verified.catalog.revision,
            revocation,
        })
    }
}

async function eligibleAutomaticUpdate(
    catalog: Catalog,
    release: Catalog['releases'][number],
) {
    const [previous, alternate] = catalog.releases
        .filter((entry) => entry.appId === release.appId)
        .toSorted((a, b) => Bun.semver.order(b.version, a.version))
    if (
        !previous ||
        Bun.semver.order(release.version, previous.version) <= 0 ||
        (alternate &&
            Bun.semver.order(previous.version, alternate.version) === 0)
    )
        return false
    // The verified distribution can be ahead of the website's restored state.
    return (
        (await runAppPipeline<unknown>('auto-update-rights', {
            previous,
            next: release,
        })) === true
    )
}
