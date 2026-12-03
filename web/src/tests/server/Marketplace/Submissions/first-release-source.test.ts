import { afterEach, expect, test, vi } from 'bun:test'
import fixtures from '@rentnerproxy/app-contracts/fixtures.json'
import { CANDIDATE_PIPELINE as pipeline } from '@/config/submissions.config.ts'
import {
    getFirstReleaseSourceService,
    listFirstReleaseOptionsService,
} from '@/server/Marketplace/Submissions/first-release-source.service.ts'
import * as githubCredentials from '@/server/Marketplace/Submissions/github-credentials.service.ts'
import { repositoryChallenge } from '@/server/Marketplace/Submissions/ownership.service.ts'
import { fixtureClaim, repository } from './submission.fixture.ts'

const claim = fixtureClaim()
const commit = 'a'.repeat(40)
const tree = 'b'.repeat(40)
const releaseId = '9007199254740997'
const tag = 'v1.2.3'
const version = '1.2.3'
const manifest = { ...fixtures.manifest, version }
const { target: _target, source: _source, ...config } = manifest

afterEach(() => vi.restoreAllMocks())

function released(id: string | number, releaseTag: string, day = '25') {
    return {
        id,
        tag_name: releaseTag,
        draft: false,
        prerelease: false,
        published_at: '2026-10-' + day + 'T02:00:00Z',
    }
}

function file(path: string, shaDigit: string, data: unknown, mode = '100644') {
    const bytes = Buffer.from(JSON.stringify(data))
    const sha = shaDigit.repeat(40)
    return {
        entry: { path, sha, mode, size: bytes.length, type: 'blob' },
        blob: {
            sha,
            encoding: 'base64',
            size: bytes.length,
            content: bytes.toString('base64').replace(/.{60}/g, '$&\n'),
        },
    }
}

function mockGitHub(
    files: ReturnType<typeof file>[] = [],
    override?: (path: string) => Response | undefined,
) {
    vi.spyOn(
        githubCredentials,
        'publicRepositoryGitHubToken',
    ).mockResolvedValue('fixture-source-token')
    const calls: string[] = []
    const request = async (...[input, init]: Parameters<typeof fetch>) => {
        const url = new URL(String(input))
        const base = '/repos/' + repository.full_name
        expect(url.origin).toBe('https://api.github.com')
        expect(url.pathname.startsWith(base)).toBe(true)
        expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer fixture-source-token',
        )
        const path = url.pathname.slice(base.length) + url.search
        calls.push(path)
        const response = override?.(path)
        if (response) return response
        if (path === '') return Response.json(repository)
        if (path === '/contents/' + pipeline.proofPath)
            return Response.json({
                type: 'file',
                encoding: 'base64',
                content: Buffer.from(repositoryChallenge(claim.id)).toString(
                    'base64',
                ),
            })
        if (path === '/releases/' + releaseId) {
            const body = JSON.stringify(released(releaseId, tag))
            return new Response(body.replace('"' + releaseId + '"', releaseId))
        }
        if (path === '/git/ref/tags/' + tag)
            return Response.json({
                ref: 'refs/tags/' + tag,
                object: { type: 'commit', sha: commit },
            })
        if (path === '/git/commits/' + commit)
            return Response.json({ sha: commit, tree: { sha: tree } })
        if (path === '/git/trees/' + tree + '?recursive=1')
            return Response.json({
                sha: tree,
                truncated: false,
                tree: files.map(({ entry }) => entry),
            })
        const blob = files.find(
            ({ entry }) => path === '/git/blobs/' + entry.sha,
        )
        if (blob) return Response.json(blob.blob)
        throw new Error('Unexpected mocked GitHub request ' + path)
    }
    return {
        calls,
        fetch: vi
            .spyOn(globalThis, 'fetch')
            .mockImplementation(
                Object.assign(request, { preconnect: fetch.preconnect }),
            ),
    }
}

test('lists stable releases by version after checking the claim proof', async () => {
    const { calls } = mockGitHub([], (path) => {
        if (path === '/releases?per_page=100&page=1')
            return Response.json([
                released(1, 'v1.5.0', '30'),
                released(2, 'v2.0.0', '01'),
                { ...released(3, 'v3.0.0'), draft: true },
                { ...released(4, 'v4.0.0'), prerelease: true },
                released(5, 'v5.0.0-rc.1'),
                released(6, '2.0.0', '12'),
            ])
        return undefined
    })
    expect(await listFirstReleaseOptionsService(claim)).toEqual([
        { id: '6', tag: '2.0.0', version: '2.0.0' },
        { id: '2', tag: 'v2.0.0', version: '2.0.0' },
        { id: '1', tag: 'v1.5.0', version: '1.5.0' },
    ])
    expect(calls).toEqual([
        '',
        '/contents/' + pipeline.proofPath,
        '/releases?per_page=100&page=1',
    ])
})

test('rejects broken ownership before requesting release options or reading a release', async () => {
    const { calls } = mockGitHub([], (path) => {
        if (path === '/contents/' + pipeline.proofPath)
            return new Response(null, { status: 404 })
        return undefined
    })
    await expect(listFirstReleaseOptionsService(claim)).rejects.toThrow(
        'ownershipChanged',
    )
    await expect(
        getFirstReleaseSourceService(claim, releaseId),
    ).rejects.toThrow('ownershipChanged')
    expect(calls).toEqual([
        '',
        '/contents/' + pipeline.proofPath,
        '',
        '/contents/' + pipeline.proofPath,
    ])
})

test('considers later release pages before selecting the highest stable version', async () => {
    mockGitHub([], (path) => {
        if (path === '/releases?per_page=100&page=1')
            return Response.json(
                Array.from({ length: 100 }, (_, index) =>
                    released(index + 1, `v1.0.${index}`),
                ),
            )
        if (path === '/releases?per_page=100&page=2')
            return Response.json([released(101, 'v2.0.0')])
        return undefined
    })
    expect((await listFirstReleaseOptionsService(claim))[0]).toEqual({
        id: '101',
        tag: 'v2.0.0',
        version: '2.0.0',
    })
})

test('reports an incomplete scan instead of proposing a partial result', async () => {
    const { calls } = mockGitHub([], (path) => {
        if (path.startsWith('/releases?'))
            return Response.json(
                Array.from({ length: 100 }, (_, index) =>
                    released(index + 1, `v1.0.${index}`),
                ),
            )
        return undefined
    })
    await expect(listFirstReleaseOptionsService(claim)).rejects.toThrow(
        'releaseUnavailable',
    )
    expect(calls.filter((path) => path.startsWith('/releases?'))).toHaveLength(
        10,
    )
})

test('pins the exact release and prefers the root template config over a generated manifest', async () => {
    const { calls } = mockGitHub([
        file('app.config.json', 'c', config),
        file('app.json', 'd', { ...manifest, version: '1.0.0' }),
        file('old/app.config.json', 'e', { ...config, version: '1.0.0' }),
        file('link/app.config.json', 'f', config, '120000'),
        file('.git/app.json', '1', manifest),
    ])
    await expect(
        getFirstReleaseSourceService(claim, releaseId),
    ).resolves.toEqual({
        commit,
        tag,
        version,
        modulePaths: ['.'],
        module: {
            path: '.',
            appId: config.id,
            version,
            display: config.display,
            configSchema: config.configSchema,
        },
    })
    expect(calls).toEqual([
        '',
        '/contents/' + pipeline.proofPath,
        '/releases/' + releaseId,
        '/git/ref/tags/' + tag,
        '/git/commits/' + commit,
        '/git/trees/' + tree + '?recursive=1',
        '/git/blobs/' + 'c'.repeat(40),
        '/git/blobs/' + 'e'.repeat(40),
    ])
})

test('requires a module preview to use the same release commit as its path list', async () => {
    const { calls } = mockGitHub()
    await expect(
        getFirstReleaseSourceService(
            claim,
            releaseId,
            'apps/web',
            'f'.repeat(40),
        ),
    ).rejects.toThrow('releaseChanged')
    expect(calls.at(-1)).toBe('/git/ref/tags/' + tag)
})

test('offers only matching valid modules and requires a choice for multiple modules', async () => {
    mockGitHub([
        file('apps/rust/app.config.json', 'c', config),
        file('apps/web/app.json', 'd', manifest),
        file('apps/broken/app.json', 'e', { ...manifest, formatVersion: 999 }),
    ])
    const source = {
        commit,
        tag,
        version,
        modulePaths: ['apps/rust', 'apps/web'],
    }
    await expect(
        getFirstReleaseSourceService(claim, releaseId),
    ).resolves.toEqual({
        ...source,
        module: null,
    })
    await expect(
        getFirstReleaseSourceService(claim, releaseId, 'apps/web'),
    ).resolves.toEqual({
        ...source,
        module: {
            path: 'apps/web',
            appId: manifest.id,
            version,
            display: manifest.display,
            configSchema: manifest.configSchema,
        },
    })
    await expect(
        getFirstReleaseSourceService(claim, releaseId, 'apps/broken'),
    ).rejects.toThrow('releaseMetadataUnavailable')
})

test('rejects truncated trees and bounds manifest lookups', async () => {
    const files = Array.from({ length: 13 }, (_, index) =>
        file('apps/a' + index + '/app.config.json', index.toString(16), config),
    )
    const truncated = mockGitHub(files, (path) => {
        if (path !== '/git/trees/' + tree + '?recursive=1') return undefined
        return Response.json({
            sha: tree,
            truncated: true,
            tree: [files[0]?.entry],
        })
    })
    await expect(
        getFirstReleaseSourceService(claim, releaseId),
    ).rejects.toThrow('releaseMetadataUnavailable')
    expect(truncated.calls.some((path) => path.startsWith('/git/blobs/'))).toBe(
        false,
    )
    vi.restoreAllMocks()

    const bounded = mockGitHub(files)
    await expect(
        getFirstReleaseSourceService(claim, releaseId),
    ).rejects.toThrow('releaseMetadataUnavailable')
    expect(bounded.calls.some((path) => path.startsWith('/git/blobs/'))).toBe(
        false,
    )
})

test('rejects unsafe URLs, unpublished releases, and a mismatched release ID', async () => {
    const { calls } = mockGitHub([], (path) => {
        if (path === '/releases/17')
            return Response.json({ ...released(17, tag), draft: true })
        if (path === '/releases/18') return Response.json(released(19, tag))
        return undefined
    })
    await expect(getFirstReleaseSourceService(claim, '../21')).rejects.toThrow(
        'releaseUnavailable',
    )
    await expect(
        getFirstReleaseSourceService(claim, '21', 'apps/../other'),
    ).rejects.toThrow('releaseMetadataUnavailable')
    expect(calls).toEqual([])
    await expect(getFirstReleaseSourceService(claim, '17')).rejects.toThrow(
        'releaseUnavailable',
    )
    await expect(getFirstReleaseSourceService(claim, '18')).rejects.toThrow(
        'releaseUnavailable',
    )
    expect(calls.some((path) => path.startsWith('/git/'))).toBe(false)
})
