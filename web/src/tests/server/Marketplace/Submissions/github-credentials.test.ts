import { afterEach, beforeEach, expect, test, vi } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jwtVerify } from 'jose'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import {
    candidateBuildsConfigured,
    candidateGitHubToken,
    candidateInstallationGitHubConfigured,
    candidateInstallationGitHubToken,
    publicRepositoryGitHubToken,
} from '@/server/Marketplace/Submissions/github-credentials.service.ts'
import { GitHubRequestError } from '@/server/Marketplace/Submissions/github.service.ts'
import {
    readPublicRepository,
    repositoryChallenge,
    RepositoryOwnershipError,
    verifyRepositoryClaim,
} from '@/server/Marketplace/Submissions/ownership.service.ts'
import { fixtureClaim, repository } from './submission.fixture.ts'

const client = 'MARKETPLACE_CANDIDATE_GITHUB_APP_CLIENT_ID'
const installation = 'MARKETPLACE_CANDIDATE_GITHUB_APP_INSTALLATION_ID'
const keyFile = 'MARKETPLACE_CANDIDATE_GITHUB_APP_PRIVATE_KEY_FILE'
const legacy = 'MARKETPLACE_CANDIDATE_GITHUB_TOKEN'
const settings = [client, installation, keyFile, legacy]
const original = settings.map((key) => [key, process.env[key]] as const)
const clientId = 'Iv1.fixture-builder'
const installationId = '123456789'
const exchangeUrl = `https://api.github.com/app/installations/${installationId}/access_tokens`
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
})
const now = 1_800_000_000_000
let directory: string | undefined

beforeEach(() => {
    for (const key of settings) delete process.env[key]
})

afterEach(async () => {
    vi.restoreAllMocks()
    for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
    if (directory) {
        await rm(directory, { recursive: true, force: true })
        directory = undefined
    }
})

async function configureApp(
    pem = privateKey.export({ type: 'pkcs1', format: 'pem' }),
) {
    directory = await mkdtemp(join(tmpdir(), 'candidate-builder-'))
    const path = join(directory, 'builder.pem')
    await writeFile(path, pem, { mode: 0o600 })
    process.env[client] = clientId
    process.env[installation] = installationId
    process.env[keyFile] = path
}

function installationToken(token: string, lifetime = 3_600_000) {
    return Response.json({
        token,
        expires_at: new Date(Date.now() + lifetime).toISOString(),
    })
}

function mockGitHub(
    handler: (...args: Parameters<typeof fetch>) => Promise<Response>,
) {
    return vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
            Object.assign(handler, { preconnect: fetch.preconnect }),
        )
}

test('shares one scoped exchange and renews the token before expiry', async () => {
    await configureApp()
    process.env[legacy] = 'unused-legacy-fixture'
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    let exchanges = 0
    const fetcher = mockGitHub(async (url, init) => {
        expect(url).toBe(exchangeUrl)
        expect(init?.method).toBe('POST')
        expect(init?.redirect).toBe('error')
        const body: unknown = JSON.parse(String(init?.body))
        expect(body).toEqual({
            repository_ids: [Number(pipeline.repositoryId)],
            permissions: { actions: 'write' },
        })
        const authorization =
            new Headers(init?.headers).get('authorization') ?? ''
        expect(authorization.startsWith('Bearer ')).toBe(true)
        const { payload } = await jwtVerify(authorization.slice(7), publicKey, {
            algorithms: ['RS256'],
            issuer: clientId,
            currentDate: new Date(Date.now()),
        })
        const second = Date.now() / 1000
        expect(payload.iat).toBe(second - 60)
        expect(payload.exp).toBe(second + 300)
        exchanges += 1
        return installationToken(`fixture-installation-${exchanges}`)
    })

    expect(candidateBuildsConfigured()).toBe(true)
    expect(fetcher).not.toHaveBeenCalled()
    expect(
        await Promise.all([
            candidateGitHubToken(),
            candidateInstallationGitHubToken(),
        ]),
    ).toEqual(['fixture-installation-1', 'fixture-installation-1'])
    clock.mockReturnValue(now + 3_539_000)
    expect(await candidateGitHubToken()).toBe('fixture-installation-1')
    expect(fetcher).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(now + 3_540_000)
    expect(await candidateGitHubToken()).toBe('fixture-installation-2')
    expect(fetcher).toHaveBeenCalledTimes(2)
})

test('requires installation credentials for release and publication automation', async () => {
    process.env[legacy] = 'fixture-legacy-token'
    expect(candidateBuildsConfigured()).toBe(true)
    expect(candidateInstallationGitHubConfigured()).toBe(false)
    await expect(candidateGitHubToken()).resolves.toBe('fixture-legacy-token')
    await expect(candidateInstallationGitHubToken()).resolves.toBeUndefined()
})

test('uses the cached installation token for all public repository checks', async () => {
    await configureApp()
    const claim = fixtureClaim()
    const commit = 'a'.repeat(40)
    const repositoryUrl = `https://api.github.com/repos/${claim.repository}`
    const proofUrl = `${repositoryUrl}/contents/${pipeline.proofPath}`
    const commitUrl = `${repositoryUrl}/git/commits/${commit}`
    const fetcher = mockGitHub((url, init) => {
        if (url === exchangeUrl)
            return Promise.resolve(installationToken('fixture-installation'))
        expect(init?.method).toBe('GET')
        expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer fixture-installation',
        )
        if (url === repositoryUrl) {
            expect(init?.redirect).toBe('manual')
            return Promise.resolve(Response.json(repository))
        }
        expect(init?.redirect).toBe('error')
        if (url === proofUrl) {
            return Promise.resolve(
                Response.json({
                    type: 'file',
                    encoding: 'base64',
                    content: Buffer.from(
                        repositoryChallenge(claim.id),
                    ).toString('base64'),
                }),
            )
        }
        expect(url).toBe(commitUrl)
        return Promise.resolve(Response.json({ sha: commit }))
    })
    expect(await readPublicRepository(claim.repository)).toEqual({
        repository: claim.repository,
        repositoryId: claim.repositoryId,
        ownerId: claim.ownerId,
    })
    await verifyRepositoryClaim(claim, commit)
    expect(await candidateGitHubToken()).toBe('fixture-installation')
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        exchangeUrl,
        repositoryUrl,
        repositoryUrl,
        proofUrl,
        commitUrl,
    ])
})

test('keeps an installation token exchange failure separate from ownership checks', async () => {
    await configureApp()
    const fetcher = mockGitHub((url) => {
        expect(url).toBe(exchangeUrl)
        return Promise.resolve(new Response(null, { status: 404 }))
    })

    await expect(verifyRepositoryClaim(fixtureClaim())).rejects.toBeInstanceOf(
        GitHubRequestError,
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
})

test('treats a permanent redirect as a moved repository without following it', async () => {
    const claim = fixtureClaim()
    const fetcher = mockGitHub((url, init) => {
        expect(url).toBe(`https://api.github.com/repos/${claim.repository}`)
        expect(init?.redirect).toBe('manual')
        expect(new Headers(init?.headers).get('X-GitHub-Api-Version')).toBe(
            '2026-03-10',
        )
        return Promise.resolve(
            Response.redirect(
                'https://api.github.com/repos/fixture/moved',
                308,
            ),
        )
    })

    await expect(
        verifyRepositoryClaim(claim, 'a'.repeat(40), 'fixture'),
    ).rejects.toBeInstanceOf(RepositoryOwnershipError)
    expect(fetcher).toHaveBeenCalledTimes(1)
})

test('does not use the legacy token if App settings are incomplete', async () => {
    expect(candidateBuildsConfigured()).toBe(false)
    expect(await candidateGitHubToken()).toBeUndefined()
    process.env[legacy] = ' legacy-fixture '
    expect(candidateBuildsConfigured()).toBe(true)
    expect(await candidateGitHubToken()).toBe('legacy-fixture')
    expect(await publicRepositoryGitHubToken()).toBe('legacy-fixture')

    process.env[client] = clientId
    expect(candidateBuildsConfigured()).toBe(false)
    expect(await candidateGitHubToken()).toBeUndefined()
    expect(await publicRepositoryGitHubToken()).toBeUndefined()
})

test('retries a failed exchange without caching the invalid token', async () => {
    await configureApp()
    const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(installationToken('expired-fixture', -1))
        .mockResolvedValueOnce(installationToken('fresh-fixture'))
    await expect(candidateGitHubToken()).rejects.toThrow('expires too soon')
    expect(await candidateGitHubToken()).toBe('fresh-fixture')
    expect(fetcher).toHaveBeenCalledTimes(2)
})

test('rejects oversized key files before sending a credential to GitHub', async () => {
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
    await configureApp(pem + ' '.repeat(8192))
    const fetcher = vi.spyOn(globalThis, 'fetch')
    await expect(candidateGitHubToken()).rejects.toThrow(
        'private key is unavailable or invalid',
    )
    expect(fetcher).not.toHaveBeenCalled()
})
