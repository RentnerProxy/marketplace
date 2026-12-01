import { z } from 'zod'
import { appVersion, commit } from '@rentnerproxy/app-contracts/schemas'
import type { AutomaticRelease } from '@/lib/Marketplace/Types/submission.types.ts'
import {
    GitHubRequestError,
    githubJson,
    githubNumericId,
} from './github.service.ts'

const stableTag = z
    .string()
    .max(65)
    .transform((tag) => (tag.startsWith('v') ? tag.slice(1) : tag))
    .pipe(appVersion)
    .refine((version) => !version.split('+', 1)[0]?.includes('-'))
const releaseResponse = z.object({
    id: githubNumericId,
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
            await githubJson(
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
    const base = `/repos/${repository}`
    try {
        const observed = parsePublishedRelease(
            await githubJson(`${base}/releases/${release.id}`, { token }),
        )
        if (observed?.id !== release.id || observed.tag !== release.tag)
            return null
        const ref = tagRef.safeParse(
            await githubJson(
                `${base}/git/ref/tags/${encodeURIComponent(release.tag)}`,
                { token },
            ),
        )
        if (!ref.success || ref.data.ref !== `refs/tags/${release.tag}`)
            return null
        let target = ref.data.object
        for (
            let depth = 0;
            target.type === 'tag' && depth < tagDepth;
            depth++
        ) {
            const tag = tagObject.safeParse(
                // oxlint-disable-next-line no-await-in-loop -- Each annotated tag names the next object.
                await githubJson(`${base}/git/tags/${target.sha}`, { token }),
            )
            if (!tag.success || tag.data.sha !== target.sha) return null
            target = tag.data.object
        }
        return target.type === 'commit'
            ? { id: release.id, tag: release.tag, commit: target.sha }
            : null
    } catch (error) {
        if (
            error instanceof GitHubRequestError &&
            [404, 409, 410].includes(error.status)
        )
            return null
        throw error
    }
}
