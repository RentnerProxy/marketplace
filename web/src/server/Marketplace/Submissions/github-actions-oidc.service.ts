import {
    createRemoteJWKSet,
    customFetch,
    jwtVerify,
    type JWTVerifyGetKey,
} from 'jose'
import { z } from 'zod'
import { readBoundedBytes } from './github.service.ts'

const issuer = 'https://token.actions.githubusercontent.com'
export const githubActionsOidcClockToleranceSeconds = 10
const jwksCooldownMs = 30_000
const jwksMaxBytes = 64 * 1024
const jwksDocument = z.object({ keys: z.array(z.looseObject({})).min(1) })
const tokenTimes = z.object({ iat: z.int(), exp: z.int() })

export class GitHubActionsOidcAuthenticationError extends Error {}

export function createGitHubActionsOidcJwkSet() {
    let retryAt = 0
    return createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), {
        timeoutDuration: 3_000,
        cacheMaxAge: 10 * 60_000,
        cooldownDuration: jwksCooldownMs,
        [customFetch]: async (url, options) => {
            if (performance.now() < retryAt)
                throw new GitHubActionsOidcAuthenticationError()
            try {
                const response = await fetch(url, {
                    ...options,
                    redirect: 'error',
                })
                if (response.status !== 200) {
                    void response.body?.cancel().catch(() => undefined)
                    throw new GitHubActionsOidcAuthenticationError()
                }
                const bytes = await readBoundedBytes(response, jwksMaxBytes)
                const document = jwksDocument.parse(
                    JSON.parse(
                        new TextDecoder('utf-8', { fatal: true }).decode(bytes),
                    ),
                )
                return Response.json(document)
            } catch {
                retryAt = performance.now() + jwksCooldownMs
                throw new GitHubActionsOidcAuthenticationError()
            }
        },
    })
}

export async function verifyGitHubActionsOidcService(
    request: Request,
    audience: string,
    getKey: JWTVerifyGetKey,
) {
    const authorization = request.headers.get('authorization')
    const match =
        authorization && authorization.length <= 8192
            ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
                  authorization,
              )
            : null
    if (!match?.[1]) throw new GitHubActionsOidcAuthenticationError()

    try {
        const { payload } = await jwtVerify(match[1], getKey, {
            issuer,
            audience,
            algorithms: ['RS256'],
            requiredClaims: ['nbf', 'iat', 'exp', 'jti'],
            clockTolerance: githubActionsOidcClockToleranceSeconds,
            maxTokenAge: '5 minutes',
        })
        const { iat, exp } = tokenTimes.parse(payload)
        if (payload.aud !== audience || exp <= iat || exp - iat > 600)
            throw new GitHubActionsOidcAuthenticationError()
        return payload
    } catch {
        throw new GitHubActionsOidcAuthenticationError()
    }
}
