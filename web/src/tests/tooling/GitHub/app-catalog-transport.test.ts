import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { catalogPublisherAudience } from '@/lib/Marketplace/catalogPublication.ts'
import { marketplacePublisher } from '../../../../../.github/scripts/release/app-catalog/marketplace.ts'

const environment = {
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-identity-request-token',
    ACTIONS_ID_TOKEN_REQUEST_URL:
        'https://runner.actions.githubusercontent.com/oidc',
}

afterEach(() => mock.restore())

test.each([
    'http://runner.actions.githubusercontent.com/oidc',
    'https://runner.actions.githubusercontent.com:8443/oidc',
    'https://example.com/oidc',
])('publisher rejects an unexpected GitHub identity origin %s', (url) => {
    expect(() =>
        marketplacePublisher({
            ...environment,
            ACTIONS_ID_TOKEN_REQUEST_URL: url,
        }),
    ).toThrow('Unexpected GitHub Actions identity origin')
})

test('publisher uses a fresh GitHub OIDC token for each public HTTPS POST', async () => {
    const fetch = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
            Response.json({ value: 'header.claims.signature' }),
        )
        .mockResolvedValueOnce(Response.json({ items: [] }))
        .mockResolvedValueOnce(
            Response.json({ value: 'header.nextclaims.signature' }),
        )
        .mockResolvedValueOnce(Response.json({ items: [] }))

    const publish = marketplacePublisher(environment)
    expect(await publish({ operation: 'queue' })).toEqual({ items: [] })
    expect(await publish({ operation: 'queue' })).toEqual({ items: [] })

    const identityUrl = new URL(environment.ACTIONS_ID_TOKEN_REQUEST_URL)
    identityUrl.searchParams.set('audience', catalogPublisherAudience)
    expect(fetch.mock.calls[0]?.[0]).toEqual(identityUrl)
    expect(fetch.mock.calls[1]?.[0]).toBe(
        'https://market.rentner.dev/api/marketplace/v1/catalog-publication',
    )
    expect(fetch.mock.calls[1]?.[1]).not.toHaveProperty('tls')
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
        method: 'POST',
        headers: { Authorization: 'Bearer header.claims.signature' },
        redirect: 'error',
    })
    expect(fetch.mock.calls[2]?.[0]).toEqual(identityUrl)
    expect(fetch.mock.calls[3]?.[1]).toMatchObject({
        headers: { Authorization: 'Bearer header.nextclaims.signature' },
    })
})
