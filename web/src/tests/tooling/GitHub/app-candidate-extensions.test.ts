import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppManifest } from '@rentnerproxy/app-contracts'
import extensionFixtures from '@rentnerproxy/app-contracts/extension-fixtures.json'
import fixtures from '@rentnerproxy/app-contracts/fixtures.json'
import {
    checkCandidateExtensions,
    checkDeclaredExtensions,
    maxExtensionBytes,
} from '../../../../../.github/scripts/ci/app-candidates/extensions.ts'

type ExtensionCase = (typeof extensionFixtures.cases)[number] & {
    permissions?: string[]
    capabilities?: { id: string; scope: string }[]
    withoutUi?: boolean
}

/** The manifest and API document of one shared SDK case, as the SDK's own tests build them. */
function inputs(fixture: ExtensionCase) {
    const manifest = structuredClone(
        fixtures.manifest,
    ) as unknown as AppManifest &
        Record<string, unknown> & { requires: Record<string, unknown> }
    if (fixture.permissions) manifest.permissions = fixture.permissions
    if (fixture.capabilities)
        manifest.capabilities =
            fixture.capabilities as AppManifest['capabilities']
    if (fixture.withoutUi) {
        delete manifest.ui
        delete manifest.requires.uiBridge
    }
    const api: Record<string, unknown> = structuredClone(extensionFixtures.api)
    if (fixture.extensions !== null)
        api['x-rentnerproxy-extensions'] = fixture.extensions
    return { manifest: manifest as AppManifest, api }
}

describe('candidate UI extensions', () => {
    for (const fixture of extensionFixtures.cases as ExtensionCase[]) {
        test(`${fixture.valid ? 'accepts' : 'rejects'} ${fixture.name}`, () => {
            const { manifest, api } = inputs(fixture)
            if (fixture.valid) {
                expect(() =>
                    checkDeclaredExtensions(manifest, api),
                ).not.toThrow()
                return
            }
            expect(() => checkDeclaredExtensions(manifest, api)).toThrow(
                'Candidate UI extensions do not match the extension catalog',
            )
        })
    }

    test('rejects a document larger than the platform reads', () => {
        const valid = extensionFixtures.cases[0] as ExtensionCase
        const { manifest, api } = inputs(valid)
        const document = structuredClone(valid.extensions) as {
            extensions: Record<string, unknown>[]
        }
        // Long but valid titles push the document past the platform's 8 KiB bound.
        document.extensions = document.extensions.map((entry) => ({
            ...entry,
            title: { en: 'T'.repeat(60), de: 'G'.repeat(60) },
        }))
        const filler = { ...document, padding: 'x'.repeat(maxExtensionBytes) }
        expect(() =>
            checkDeclaredExtensions(manifest, {
                ...api,
                'x-rentnerproxy-extensions': filler,
            }),
        ).toThrow('exceed the 8 KiB the platform reads')
    })

    test('reads the API document the manifest names from the package', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'candidate-extensions-'))
        try {
            const valid = extensionFixtures.cases[0] as ExtensionCase
            const { manifest, api } = inputs(valid)
            await mkdir(join(directory, 'api'), { recursive: true })
            await writeFile(join(directory, manifest.api), JSON.stringify(api))
            expect(await checkCandidateExtensions(directory, manifest)).toEqual(
                valid.extensions as never,
            )
            const invalid = inputs(
                extensionFixtures.cases.find(
                    ({ valid: ok }) => !ok,
                ) as ExtensionCase,
            )
            await writeFile(
                join(directory, manifest.api),
                JSON.stringify(invalid.api),
            )
            await expect(
                checkCandidateExtensions(directory, invalid.manifest),
            ).rejects.toThrow('do not match the extension catalog')
        } finally {
            await rm(directory, { recursive: true, force: true })
        }
    })
})
