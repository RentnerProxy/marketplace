import { expect, test } from 'bun:test'
import { generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { catalogPublisherAudience } from '@/lib/Marketplace/catalogPublication.ts'
import { releaseNotificationAudience } from '@/lib/Marketplace/releaseNotification.ts'
import { GitHubActionsOidcAuthenticationError } from '@/server/Marketplace/Submissions/github-actions-oidc.service.ts'
import {
    PublisherAuthenticationError,
    authenticateCatalogPublisherService,
} from '@/server/Marketplace/Submissions/publisher-auth.service.ts'
import { authenticateReleaseNotificationService } from '@/server/Marketplace/Submissions/release-notification-auth.service.ts'

const { privateKey, publicKey } = await generateKeyPair('RS256')
const now = Math.floor(Date.now() / 1000)
const repositoryId = '9007199254740993'
const repositoryOwnerId = '9007199254740994'

async function signedRequest(changes: JWTPayload = {}) {
    const token = await new SignJWT({
        iss: 'https://token.actions.githubusercontent.com',
        aud: releaseNotificationAudience,
        iat: now,
        nbf: now - 1,
        exp: now + 300,
        jti: 'release-notification-1',
        repository_id: repositoryId,
        repository_owner_id: repositoryOwnerId,
        event_name: 'push',
        ...changes,
    })
        .setProtectedHeader({ alg: 'RS256', kid: 'release-test-key' })
        .sign(privateKey)
    return new Request('https://marketplace.example.test', {
        headers: { authorization: `Bearer ${token}` },
    })
}

test('preserves verified immutable IDs without numeric coercion', async () => {
    const request = await signedRequest()
    expect(
        await authenticateReleaseNotificationService(request, () => publicKey),
    ).toEqual({ repositoryId, repositoryOwnerId })
    await expect(
        authenticateCatalogPublisherService(request, () => publicKey),
    ).rejects.toBeInstanceOf(PublisherAuthenticationError)
})

test.each([
    ['wrong issuer', { iss: 'https://github.example.test' }],
    ['publisher audience', { aud: catalogPublisherAudience }],
    [
        'mixed audiences',
        { aud: [releaseNotificationAudience, catalogPublisherAudience] },
    ],
    ['missing repository ID', { repository_id: undefined }],
    ['numeric repository ID', { repository_id: 123 }],
    ['noncanonical owner ID', { repository_owner_id: '001' }],
    ['missing owner ID', { repository_owner_id: undefined }],
    ['missing token ID', { jti: undefined }],
    ['empty token ID', { jti: '' }],
    ['missing not-before time', { nbf: undefined }],
    ['expired token', { iat: now - 90, exp: now - 20 }],
    ['stale token', { iat: now - 450 }],
    ['premature token', { nbf: now + 60 }],
    ['excessive lifespan', { exp: now + 601 }],
] satisfies [string, JWTPayload][])('rejects %s', async (_name, claims) => {
    const request = await signedRequest(claims)
    await expect(
        authenticateReleaseNotificationService(request, () => publicKey),
    ).rejects.toBeInstanceOf(GitHubActionsOidcAuthenticationError)
})

test('rejects absent and forged bearer credentials', async () => {
    const anonymous = new Request('https://marketplace.example.test')
    const forgedKey = (await generateKeyPair('RS256')).publicKey
    await expect(
        authenticateReleaseNotificationService(anonymous, () => publicKey),
    ).rejects.toBeInstanceOf(GitHubActionsOidcAuthenticationError)
    await expect(
        authenticateReleaseNotificationService(
            await signedRequest(),
            () => forgedKey,
        ),
    ).rejects.toBeInstanceOf(GitHubActionsOidcAuthenticationError)
})
