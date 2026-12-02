import { githubId } from '@rentnerproxy/app-contracts/schemas'
import type { JWTVerifyGetKey } from 'jose'
import { z } from 'zod'
import { releaseNotificationAudience } from '@/lib/Marketplace/releaseNotification.ts'
import {
    GitHubActionsOidcAuthenticationError,
    createGitHubActionsOidcJwkSet,
    verifyGitHubActionsOidcService,
} from './github-actions-oidc.service.ts'

const keys = createGitHubActionsOidcJwkSet()
const releaseClaims = z.object({
    repository_id: githubId,
    repository_owner_id: githubId,
    jti: z.string().min(1),
})

export async function authenticateReleaseNotificationService(
    request: Request,
    getKey: JWTVerifyGetKey = keys,
) {
    const payload = await verifyGitHubActionsOidcService(
        request,
        releaseNotificationAudience,
        getKey,
    )
    const claims = releaseClaims.safeParse(payload)
    if (!claims.success) throw new GitHubActionsOidcAuthenticationError()

    return {
        repositoryId: claims.data.repository_id,
        repositoryOwnerId: claims.data.repository_owner_id,
    }
}
