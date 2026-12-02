import { z } from 'zod'
import { appVersion, commit } from '@rentnerproxy/app-contracts/schemas'
import type { AutomaticRelease } from '@/lib/Marketplace/Types/submission.types.ts'
import {
    GitHubRequestError,
    githubExactId,
    githubJson,
    githubJsonWithExactIds,
} from './github.service.ts'

const stableTag = z
    .string()
    .max(65)
    .transform((tag) => (tag.startsWith('v') ? tag.slice(1) : tag))
    .pipe(appVersion)
    .refine((version) => !version.split('+', 1)[0]?.includes('-'))
const releaseResponse = z.object({
    id: githubExactId,
    tag_name: z.string().max(65),
    draft: z.literal(false),
    prerelease: z.literal(false),
    published_at: z.iso.datetime(),
})
const object = z.object({ type: z.enum(['commit', 'tag']), sha: commit })
const tagRef = z.object({ ref: z.string(), object })
const tagObject = z.object({ sha: commit, object })
const releasePageSize = 20
const releasePageLimit = 3
const releasePage = z.array(z.unknown()).max(releasePageSize)
const tagDepth = 4

function parsePublishedRelease(value: unknown) {
    const release = releaseResponse.safeParse(value)
    if (!release.success) return null
    const version = stableTag.safeParse(release.data.tag_name)
    return version.success
        ? {
              id: release.data.id,
              tag: release.data.tag_name,
              version: version.data,
          }
        : null
}

export async function listPublishedReleaseUpdates(
    repository: string,
    version: string,
    token: string,
) {
    const releases: NonNullable<ReturnType<typeof parsePublishedRelease>>[] = []
    for (let page = 1; page <= releasePageLimit; page++) {
        const entries = releasePage.parse(
            // oxlint-disable-next-line no-await-in-loop -- A short page ends the bounded scan.
            await githubJsonWithExactIds(
                `/repos/${repository}/releases?per_page=${releasePageSize}&page=${page}`,
                { token },
            ),
        )
        for (const entry of entries) {
            const release = parsePublishedRelease(entry)
            if (release && Bun.semver.order(release.version, version) > 0)
                releases.push(release)
        }
        if (entries.length < releasePageSize) break
    }
    return releases.toSorted((a, b) => Bun.semver.order(a.version, b.version))
}

export async function pinPublishedRelease(
    repository: string,
    release: Pick<AutomaticRelease, 'id' | 'tag'>,
    token: string,
): Promise<AutomaticRelease | null> {
    try {
        const pinned = await pinPublishedReleaseById(
            repository,
            release.id,
            token,
            release.tag,
        )
        return pinned?.release ?? null
    } catch (error) {
        if (isReleaseSourceUnavailable(error)) return null
        throw error
    }
}

export function isReleaseSourceUnavailable(error: unknown) {
    return (
        error instanceof GitHubRequestError &&
        [404, 409, 410].includes(error.status)
    )
}

export async function pinPublishedReleaseById(
    repository: string,
    releaseId: string,
    token: string,
    expectedTag?: string,
): Promise<{ release: AutomaticRelease; version: string } | null> {
    const base = `/repos/${repository}`
    const observed = parsePublishedRelease(
        await githubJsonWithExactIds(`${base}/releases/${releaseId}`, {
            token,
        }),
    )
    if (
        observed?.id !== releaseId ||
        (expectedTag !== undefined && observed.tag !== expectedTag)
    )
        return null
    const { id, tag, version } = observed
    const ref = tagRef.safeParse(
        await githubJson(`${base}/git/ref/tags/${encodeURIComponent(tag)}`, {
            token,
        }),
    )
    if (!ref.success || ref.data.ref !== `refs/tags/${tag}`) return null
    let target = ref.data.object
    for (let depth = 0; target.type === 'tag' && depth < tagDepth; depth++) {
        const annotated = tagObject.safeParse(
            // oxlint-disable-next-line no-await-in-loop -- Each annotated tag names the next object.
            await githubJson(`${base}/git/tags/${target.sha}`, { token }),
        )
        if (!annotated.success || annotated.data.sha !== target.sha) return null
        target = annotated.data.object
    }
    return target.type === 'commit'
        ? { release: { id, tag, commit: target.sha }, version }
        : null
}
