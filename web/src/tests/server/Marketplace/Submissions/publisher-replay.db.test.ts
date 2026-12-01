import { afterEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { marketplacePublisherReceipts } from '@/db/schema.ts'
import { consumeCatalogPublisherReceipt } from '@/server/Marketplace/Submissions/publisher-replay.service.ts'

const digest = '3'.repeat(64)
const matchingDigest = eq(marketplacePublisherReceipts.digest, digest)

afterEach(async () => {
    await db.delete(marketplacePublisherReceipts).where(matchingDigest)
})

test('accepts a publisher receipt once across concurrent transactions', async () => {
    const expiry = new Date(Date.now() + 300_000)
    const accepted = await Promise.all(
        Array.from({ length: 8 }, () =>
            consumeCatalogPublisherReceipt(digest, expiry),
        ),
    )
    expect(accepted.filter(Boolean)).toHaveLength(1)
    const rows = await db
        .select()
        .from(marketplacePublisherReceipts)
        .where(matchingDigest)
    expect(rows).toEqual([{ digest, expiresAt: expiry }])
})

test('expires receipts and refuses a request outside its validity window', async () => {
    const expiry = new Date(Date.now() - 60_000)
    await db
        .insert(marketplacePublisherReceipts)
        .values({ digest, expiresAt: expiry })
    expect(await consumeCatalogPublisherReceipt(digest, expiry)).toBe(false)
    const rows = await db
        .select()
        .from(marketplacePublisherReceipts)
        .where(matchingDigest)
    expect(rows).toHaveLength(0)
})
