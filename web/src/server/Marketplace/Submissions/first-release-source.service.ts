import { z } from 'zod'
import {
    appManifest,
    commit as sha,
    githubId,
} from '@rentnerproxy/app-contracts/schemas'
import type { marketplaceRepositoryClaims } from '@/db/schema.ts'
import { sourcePath } from '@/lib/Marketplace/sourceRequest.ts'
import { publicRepositoryGitHubToken } from './github-credentials.service.ts'
import {
    listPublishedReleases,
    pinPublishedReleaseById,
} from './github-release.service.ts'
import { githubJson } from './github.service.ts'
import { verifyRepositoryClaim } from './ownership.service.ts'

type Claim = typeof marketplaceRepositoryClaims.$inferSelect
const maxManifestBytes = 64 * 1024
const maxManifestLocations = 12
const configFilename = 'app.config.json'
const appFilename = 'app.json'
const appConfig = appManifest.omit({ target: true, source: true })
const sourceManifest = z.union([appConfig, appManifest])
const commitResponse = z.object({ sha, tree: z.object({ sha }) })
const treeResponse = z.object({
    sha,
    truncated: z.literal(false),
    tree: z.array(
        z.object({
            path: z.string(),
            mode: z.string(),
            type: z.string(),
            size: z.number().int().nonnegative().optional(),
            sha,
        }),
    ),
})
const blobResponse = z.object({
    sha,
    size: z.number().int().min(1).max(maxManifestBytes),
    encoding: z.literal('base64'),
    content: z
        .string()
        .max(maxManifestBytes * 2)
        .transform((value) => value.replaceAll('\n', ''))
        .pipe(z.base64()),
})

export async function listFirstReleaseOptionsService(claim: Claim) {
    const token = await publicRepositoryGitHubToken()
    await verifyRepositoryClaim(claim, undefined, token)
    try {
        return await listPublishedReleases(claim.repository, token)
    } catch (cause) {
        throw new Error('releaseUnavailable', { cause })
    }
}

export async function getFirstReleaseSourceService(
    claim: Claim,
    releaseId: string,
    path?: string,
    expectedCommit?: string,
) {
    if (!githubId.safeParse(releaseId).success)
        throw new Error('releaseUnavailable')
    if (path !== undefined && !sourcePath.safeParse(path).success)
        throw new Error('releaseMetadataUnavailable')

    const token = await publicRepositoryGitHubToken()
    await verifyRepositoryClaim(claim, undefined, token)
    const pinned = await pinPublishedReleaseById(
        claim.repository,
        releaseId,
        token,
    ).catch((cause) => {
        throw new Error('releaseUnavailable', { cause })
    })
    if (!pinned) throw new Error('releaseUnavailable')
    const { commit, tag } = pinned.release
    const { version } = pinned
    if (expectedCommit !== undefined && commit !== expectedCommit)
        throw new Error('releaseChanged')

    const base = '/repos/' + claim.repository + '/git'
    try {
        const manifests = await readManifestLocations(base, commit, token)
        const modules = (
            await Promise.all(
                manifests.map((manifest) =>
                    readModule(base, manifest, version, token),
                ),
            )
        ).filter((module) => module !== null)
        const selectedPath =
            path ?? (modules.length === 1 ? modules[0]?.path : undefined)
        const module = selectedPath
            ? modules.find((entry) => entry.path === selectedPath)
            : null
        if (modules.length === 0 || module === undefined)
            throw new Error('No matching app manifest')
        return {
            commit,
            tag,
            version,
            modulePaths: modules.map((entry) => entry.path),
            module,
        }
    } catch (cause) {
        throw new Error('releaseMetadataUnavailable', { cause })
    }
}

type ManifestLocation = {
    path: string
    filename: typeof configFilename | typeof appFilename
    sha: string
    size: number
}

async function readManifestLocations(
    base: string,
    commit: string,
    token: string | undefined,
) {
    const source = commitResponse.parse(
        await githubJson(base + '/commits/' + commit, { token }),
    )
    if (source.sha !== commit) throw new Error('Unexpected Git commit')
    const tree = treeResponse.parse(
        await githubJson(base + '/trees/' + source.tree.sha + '?recursive=1', {
            token,
        }),
    )
    if (tree.sha !== source.tree.sha) throw new Error('Unexpected Git tree')
    const locations = new Map<string, ManifestLocation>()
    for (const entry of tree.tree) {
        const separator = entry.path.lastIndexOf('/')
        const filename = entry.path.slice(separator + 1)
        if (filename !== configFilename && filename !== appFilename) continue
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
            continue
        if (!entry.size || entry.size > maxManifestBytes) continue
        const path = separator < 0 ? '.' : entry.path.slice(0, separator)
        if (
            separator >= 0 &&
            (path === '.' || !sourcePath.safeParse(path).success)
        )
            continue
        // The build templates use app.config.json even when app.json is present.
        if (!locations.has(path) || filename === configFilename) {
            locations.set(path, {
                path,
                filename,
                sha: entry.sha,
                size: entry.size,
            })
        }
        if (locations.size > maxManifestLocations)
            throw new Error('Git tree contains too many app manifest locations')
    }
    return [...locations.values()].toSorted((a, b) =>
        a.path.localeCompare(b.path),
    )
}

async function readModule(
    base: string,
    location: ManifestLocation,
    version: string,
    token: string | undefined,
) {
    const blob = blobResponse.parse(
        await githubJson(base + '/blobs/' + location.sha, { token }),
    )
    const bytes = Buffer.from(blob.content, 'base64')
    if (
        blob.sha !== location.sha ||
        blob.size !== location.size ||
        bytes.byteLength !== location.size
    )
        throw new Error('Unexpected Git blob')

    const schema =
        location.filename === configFilename ? appConfig : sourceManifest
    let input: unknown
    try {
        input = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        )
    } catch {
        return null
    }
    const manifest = schema.safeParse(input)
    if (!manifest.success || manifest.data.version !== version) return null
    const { id, display, configSchema } = manifest.data
    return {
        path: location.path,
        appId: id,
        version,
        display,
        ...(configSchema ? { configSchema } : {}),
    }
}
