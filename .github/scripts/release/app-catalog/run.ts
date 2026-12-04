import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { commit, githubId } from '@rentnerproxy/app-contracts/schemas'
import { CANDIDATE_PIPELINE as pipeline } from '../../../../web/src/config/submissions.config.ts'
import { requireDriverCheckout } from '../../ci/app-candidates/context.ts'
import { withCandidateBundle } from './artifact.ts'
import {
    openCatalogCore,
    maxSigningKeyBytes,
    type CatalogCore,
} from './catalog-core.ts'
import { createDistribution } from './distribution.ts'
import {
    catalogPublicationHasWork,
    marketplacePublisher,
} from './marketplace.ts'
import {
    maintainDistributionCatalog,
    publishCatalogQueue,
    refreshDistributionCatalog,
} from './publisher.ts'

function setting(name: string) {
    const value = process.env[name]
    if (!value?.trim()) throw new Error(`Missing required setting ${name}`)
    return value.trim()
}

function rootBytes(value: string) {
    if (value.length > 128 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
        throw new Error('Invalid encoded catalog root')
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') !== value)
        throw new Error('Catalog root must use canonical Base64')
    return bytes
}

async function openWorkflowCatalogCore(publication: boolean) {
    // The launcher writes NUL-terminated PEM fields and closes the private pipe.
    const keyCount = publication ? 3 : 2
    const payload = Buffer.alloc(keyCount * (maxSigningKeyBytes + 1))
    let written = 0
    try {
        for await (const chunk of Bun.stdin.stream()) {
            try {
                if (chunk.byteLength > payload.byteLength - written)
                    throw new Error('Invalid catalog signing input size')
                payload.set(chunk, written)
                written += chunk.byteLength
            } finally {
                chunk.fill(0)
            }
        }
        const received = payload.subarray(0, written)
        let start = 0
        function key() {
            const end = received.indexOf(0, start)
            if (end <= start || end - start > maxSigningKeyBytes)
                throw new Error('Invalid catalog signing input')
            const value = received.subarray(start, end)
            start = end + 1
            return value
        }
        const snapshot = key()
        const timestamp = key()
        const keys = publication
            ? { snapshot, timestamp, targets: key() }
            : { snapshot, timestamp }
        if (start !== received.byteLength)
            throw new Error('Unexpected catalog signing input')
        return openCatalogCore(keys)
    } finally {
        payload.fill(0)
    }
}

async function bootstrap(core: CatalogCore, destination: string, root: Buffer) {
    const files = await core.bootstrap(root)
    const out = resolve(destination)
    await mkdir(out, { mode: 0o700 })
    for (const [name, bytes] of files) {
        const path = join(out, name)
        // Specify a fresh destination and never replace previously signed bytes.
        // oxlint-disable-next-line no-await-in-loop
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        // oxlint-disable-next-line no-await-in-loop
        await writeFile(path, bytes, { flag: 'wx', mode: 0o644 })
    }
    console.log(
        'Created a signed bootstrap catalog in the requested local directory',
    )
}

async function requireCatalogWorkflow() {
    if (
        process.env.GITHUB_ACTIONS !== 'true' ||
        process.env.GITHUB_REPOSITORY !== pipeline.repository ||
        process.env.GITHUB_REPOSITORY_ID !== pipeline.repositoryId ||
        process.env.GITHUB_REF !== 'refs/heads/' + pipeline.branch ||
        !['schedule', 'workflow_dispatch'].includes(
            process.env.GITHUB_EVENT_NAME ?? '',
        ) ||
        process.env.GITHUB_WORKFLOW_REF !==
            pipeline.repository +
                '/.github/workflows/app-catalog-publish.yml@refs/heads/' +
                pipeline.branch
    )
        throw new Error(
            'Catalog publication requires the protected Marketplace workflow on main',
        )
    const sha = commit.parse(process.env.GITHUB_SHA)
    if (process.env.GITHUB_WORKFLOW_SHA !== sha)
        throw new Error('Catalog workflow and source commits differ')
    await requireDriverCheckout(sha)
}

// Every installation verifies the live timestamp, unlike a single queue item.
class MetadataRefreshError extends Error {
    constructor(cause: unknown) {
        super('Signed catalog metadata refresh failed', { cause })
    }
}

// Never print request, artifact or key material from this privileged job.
function publicMessage(error: unknown): string {
    const message =
        error instanceof MetadataRefreshError
            ? `${error.message}: ${publicMessage(error.cause)}`
            : error instanceof z.ZodError
              ? 'Catalog metadata or publisher response violates its schema'
              : error instanceof Error
                ? error.message
                : 'Catalog publication failed'
    return message.replace(/\p{Cc}/gu, ' ').slice(0, 260)
}

// Renewal reads only the public distribution and its keys, so it keeps the live
// timestamp valid while the Marketplace or its private network is unavailable.
async function refreshCatalog(core: CatalogCore, root: Buffer) {
    const distribution = createDistribution(
        setting('APP_CATALOG_DISTRIBUTION_TOKEN'),
    )
    let targetsDue: boolean
    try {
        targetsDue = await refreshDistributionCatalog(core, distribution, root)
    } catch (error) {
        throw new MetadataRefreshError(error)
    }
    if (process.env.GITHUB_OUTPUT)
        await appendFile(
            process.env.GITHUB_OUTPUT,
            `targets_due=${targetsDue}\n`,
        )
    console.log('Signed catalog metadata is current')
}

async function maintainCatalog(core: CatalogCore, root: Buffer) {
    const distribution = createDistribution(
        setting('APP_CATALOG_DISTRIBUTION_TOKEN'),
    )
    const next = process.env.APP_CATALOG_NEXT_ROOT?.trim()
    try {
        await maintainDistributionCatalog(
            core,
            distribution,
            root,
            next ? rootBytes(next) : undefined,
        )
    } catch (error) {
        throw new MetadataRefreshError(error)
    }
    console.log('Signed catalog metadata is current')
}

async function publishCatalog(core: CatalogCore, root: Buffer) {
    const distribution = createDistribution(
        setting('APP_CATALOG_DISTRIBUTION_TOKEN'),
    )
    const marketplace = marketplacePublisher(process.env)
    const sourceToken = setting('GH_TOKEN')
    const runnerTemp = setting('RUNNER_TEMP')
    await publishCatalogQueue({
        distribution,
        marketplace,
        run: {
            runId: githubId.parse(process.env.GITHUB_RUN_ID),
            attempt: z
                .int()
                .positive()
                .parse(Number(githubId.parse(process.env.GITHUB_RUN_ATTEMPT))),
        },
        root,
        core,
        withBundle: (handoff, use) =>
            withCandidateBundle(handoff, sourceToken, runnerTemp, use),
    })
    console.log('Marketplace publication queue processed')
}

async function checkPublicationQueue() {
    const hasWork = await catalogPublicationHasWork(process.env).catch(() => {
        console.warn(
            'Marketplace queue probe failed. The publisher will retry.',
        )
        return true
    })
    await appendFile(setting('GITHUB_OUTPUT'), `has_work=${hasWork}\n`)
}

async function main() {
    const [command, destination, ...rest] = process.argv.slice(2)
    if (
        rest.length ||
        ![
            'bootstrap',
            'refresh',
            'maintain',
            'publish',
            'check-queue',
        ].includes(command ?? '') ||
        (command === 'bootstrap' ? !destination : destination !== undefined)
    )
        throw new Error(
            'Expected bootstrap <new-directory>, refresh, maintain, publish or check-queue',
        )
    if (
        command === 'bootstrap' &&
        (!destination?.trim() ||
            Buffer.byteLength(destination) > 4096 ||
            /\p{Cc}/u.test(destination))
    )
        throw new Error('Invalid bootstrap destination directory')

    if (command !== 'bootstrap') await requireCatalogWorkflow()
    if (command === 'check-queue') return checkPublicationQueue()
    if (command === 'refresh' && process.env.GITHUB_EVENT_NAME !== 'schedule')
        throw new Error('Catalog renewal requires a scheduled workflow run')
    const root = rootBytes(setting('APP_CATALOG_TRUSTED_ROOT'))
    const core = await openWorkflowCatalogCore(command !== 'refresh')
    try {
        if (command === 'bootstrap' && destination) {
            await bootstrap(core, destination, root)
        } else if (command === 'refresh') {
            await refreshCatalog(core, root)
        } else if (command === 'maintain') {
            await maintainCatalog(core, root)
        } else {
            await publishCatalog(core, root)
        }
    } finally {
        await core.close()
    }
}

if (import.meta.main) {
    try {
        await main()
    } catch (error) {
        const message = publicMessage(error)
        // An annotation shows the cause on the run summary, not only in the log.
        if (process.env.GITHUB_ACTIONS === 'true')
            console.log(
                '::error title=App catalog publisher::' +
                    message.replaceAll('%', '%25'),
            )
        else console.error('App catalog publisher: ' + message)
        process.exitCode = 1
    }
}
