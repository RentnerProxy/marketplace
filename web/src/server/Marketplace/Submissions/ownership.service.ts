import { z } from 'zod'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import type { marketplaceRepositoryClaims } from '@/db/schema.ts'
import { repositoryName } from '@/lib/Marketplace/sourceRequest.ts'
import { commit } from '@rentnerproxy/app-contracts/schemas'
import { publicRepositoryGitHubToken } from './github-credentials.service.ts'
import {
    GitHubRequestError,
    githubExactId,
    githubJson,
    githubJsonWithExactIds,
} from './github.service.ts'

export class RepositoryOwnershipError extends Error {
    constructor(options?: ErrorOptions) {
        super('ownershipChanged', options)
    }
}

const repositoryResponse = z.object({
    id: githubExactId,
    full_name: repositoryName,
    private: z.boolean(),
    owner: z.object({ id: githubExactId }),
})

export async function readPublicRepository(repository: string) {
    return fetchPublicRepository(
        repository,
        await publicRepositoryGitHubToken(),
    )
}

async function fetchPublicRepository(
    repository: string,
    token: string | undefined,
) {
    try {
        const info = repositoryResponse.parse(
            await githubJsonWithExactIds('/repos/' + repository, {
                token,
                redirect: 'manual',
            }),
        )
        if (
            info.private ||
            info.full_name.toLowerCase() !== repository.toLowerCase()
        ) {
            throw new RepositoryOwnershipError()
        }
        return {
            repository: info.full_name,
            repositoryId: info.id,
            ownerId: info.owner.id,
        }
    } catch (error) {
        if (
            error instanceof GitHubRequestError &&
            [301, 302, 307, 308, 404].includes(error.status)
        ) {
            throw new RepositoryOwnershipError({ cause: error })
        }
        throw error
    }
}

const proofFile = z.object({
    type: z.literal('file'),
    encoding: z.literal('base64'),
    content: z.string().max(200),
})

export function repositoryChallenge(id: string) {
    return 'rentnerproxy-marketplace:' + id
}

export async function verifyRepositoryClaim(
    claim: typeof marketplaceRepositoryClaims.$inferSelect,
    sourceCommit?: string,
    installationToken?: string,
) {
    // A failed credential exchange cannot establish that the repository changed.
    const token = installationToken ?? (await publicRepositoryGitHubToken())
    try {
        const info = await fetchPublicRepository(claim.repository, token)
        if (
            info.repositoryId !== claim.repositoryId ||
            info.ownerId !== claim.ownerId
        ) {
            throw new RepositoryOwnershipError()
        }
        // A commit or PR supplied by the developer cannot choose this ref.
        const proof = proofFile.safeParse(
            await githubJson(
                '/repos/' + info.repository + '/contents/' + pipeline.proofPath,
                { token },
            ),
        )
        if (
            !proof.success ||
            Buffer.from(proof.data.content, 'base64')
                .toString('utf8')
                .trim() !== repositoryChallenge(claim.id)
        ) {
            throw new RepositoryOwnershipError()
        }
        if (sourceCommit) {
            const infoAtCommit = z
                .object({ sha: commit })
                .parse(
                    await githubJson(
                        '/repos/' +
                            info.repository +
                            '/git/commits/' +
                            sourceCommit,
                        { token },
                    ),
                )
            if (infoAtCommit.sha !== sourceCommit)
                throw new RepositoryOwnershipError()
        }
    } catch (error) {
        if (
            error instanceof GitHubRequestError &&
            [404, 409].includes(error.status)
        ) {
            throw new RepositoryOwnershipError({ cause: error })
        }
        throw error
    }
}

export function candidateNamespace(ownerId: string, repositoryId: string) {
    return (
        'gh-' +
        BigInt(ownerId).toString(36) +
        '-' +
        BigInt(repositoryId).toString(36)
    )
}
