import { afterEach, expect, test, vi } from 'bun:test'
import {
    listPublishedReleaseUpdates,
    pinPublishedRelease,
} from '@/server/Marketplace/Submissions/github-release.service.ts'
import { requestCatalogPublication } from '@/server/Marketplace/Submissions/release-automation.worker.ts'

const repository = 'fixture-owner/fixture-repo'
const token = 'fixture-installation-token'
const released = (id: number, tag: string) => ({
    id,
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: '2026-10-25T02:00:00Z',
})

afterEach(() => vi.restoreAllMocks())

function mockGitHub(respond: (path: string) => Response) {
    const request = async (...[input, init]: Parameters<typeof fetch>) => {
        const url = new URL(String(input))
        expect(url.origin).toBe('https://api.github.com')
        expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer ' + token,
        )
        const prefix = '/repos/' + repository
        expect(url.pathname.startsWith(prefix + '/')).toBe(true)
        return respond(url.pathname.slice(prefix.length) + url.search)
    }
    return vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
            Object.assign(request, { preconnect: fetch.preconnect }),
        )
}

test('discovers stable published releases newer than the running catalog version', async () => {
    mockGitHub((path) => {
        expect(path).toBe('/releases?per_page=20&page=1')
        return Response.json([
            released(1, 'v1.2.0'),
            { ...released(2, 'v2.0.0'), draft: true },
            { ...released(3, 'v3.0.0'), prerelease: true },
            released(4, 'v2.1.0-beta.2'),
            { ...released(5, 'v4.0.0'), published_at: null },
            released(6, 'unversioned'),
            released(7, 'v1.0.0'),
            released(8, '1.1.0'),
        ])
    })
    expect(
        await listPublishedReleaseUpdates(repository, '1.0.0', token),
    ).toEqual([
        { id: '8', tag: '1.1.0', version: '1.1.0' },
        { id: '1', tag: 'v1.2.0', version: '1.2.0' },
    ])
})

test('finds a stable update beyond a full page of prereleases', async () => {
    const calls: string[] = []
    const mock = mockGitHub((path) => {
        calls.push(path)
        if (path.endsWith('&page=1'))
            return Response.json(
                Array.from({ length: 20 }, (_, i) => ({
                    ...released(i + 1, 'v1.2.0'),
                    prerelease: true,
                })),
            )
        return Response.json([released(21, 'v1.1.0')])
    })
    expect(
        await listPublishedReleaseUpdates(repository, '1.0.0', token),
    ).toEqual([{ id: '21', tag: 'v1.1.0', version: '1.1.0' }])
    expect(calls).toEqual([
        '/releases?per_page=20&page=1',
        '/releases?per_page=20&page=2',
    ])
    expect(mock).toHaveBeenCalledTimes(2)
})

test('caps the number of full release pages per scan', async () => {
    const mock = mockGitHub(() =>
        Response.json(
            Array.from({ length: 20 }, (_, i) => ({
                ...released(i + 1, 'v1.2.0'),
                prerelease: true,
            })),
        ),
    )
    expect(
        await listPublishedReleaseUpdates(repository, '1.0.0', token),
    ).toEqual([])
    expect(mock).toHaveBeenCalledTimes(3)
})

test('pins the exact published release to the commit of an annotated tag', async () => {
    const tag = 'a'.repeat(40)
    const commit = 'b'.repeat(40)
    const mock = mockGitHub((path) => {
        if (path === '/releases/17')
            return Response.json(released(17, 'v1.2.0'))
        if (path === '/git/ref/tags/v1.2.0')
            return Response.json({
                ref: 'refs/tags/v1.2.0',
                object: { type: 'tag', sha: tag },
            })
        expect(path).toBe('/git/tags/' + tag)
        return Response.json({
            sha: tag,
            object: { type: 'commit', sha: commit },
        })
    })
    expect(
        await pinPublishedRelease(
            repository,
            { id: '17', tag: 'v1.2.0' },
            token,
        ),
    ).toEqual({
        id: '17',
        tag: 'v1.2.0',
        commit,
    })
    expect(mock).toHaveBeenCalledTimes(3)
})

test('does not pin a renamed release or a nonmatching Git ref', async () => {
    const mock = mockGitHub((path) => {
        if (path === '/releases/17')
            return Response.json(released(17, 'v1.2.1'))
        if (path === '/releases/18')
            return Response.json(released(18, 'v1.2.0'))
        expect(path).toBe('/git/ref/tags/v1.2.0')
        return Response.json({
            ref: 'refs/tags/v1.2.1',
            object: { type: 'commit', sha: 'b'.repeat(40) },
        })
    })
    await expect(
        pinPublishedRelease(repository, { id: '17', tag: 'v1.2.0' }, token),
    ).resolves.toBeNull()
    await expect(
        pinPublishedRelease(repository, { id: '18', tag: 'v1.2.0' }, token),
    ).resolves.toBeNull()
    expect(mock).toHaveBeenCalledTimes(3)
})

test('dispatches the protected catalog workflow on main using the supplied installation token', async () => {
    const request = async (...[input, init]: Parameters<typeof fetch>) => {
        expect(String(input)).toBe(
            'https://api.github.com/repos/RentnerProxy/marketplace/actions/workflows/app-catalog-publish.yml/dispatches',
        )
        expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer ' + token,
        )
        expect(init?.method).toBe('POST')
        expect(init?.body).toBe('{"ref":"main"}')
        return new Response(null, { status: 204 })
    }
    const mock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
            Object.assign(request, { preconnect: fetch.preconnect }),
        )
    await expect(requestCatalogPublication(token)).resolves.toBeUndefined()
    expect(mock).toHaveBeenCalledTimes(1)
})
