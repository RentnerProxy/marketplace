import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
    checkUiExtensions,
    ContractError,
    type AppManifest,
} from '@rentnerproxy/app-contracts'

/** The platform reads `x-rentnerproxy-extensions` only up to this size and ignores larger ones. */
export const maxExtensionBytes = 8 * 1024

/**
 * The UI extensions a candidate declares in `x-rentnerproxy-extensions` of its API document must
 * be ones the platform shows: a supported catalog version, known targets, unique IDs within the
 * per-target limits, manifest permissions, and routes and operations the app declares, with the
 * access a host table column needs. The platform would otherwise drop them at install without a
 * word, so the candidate fails here with the reason.
 */
export async function checkCandidateExtensions(
    packageDirectory: string,
    manifest: AppManifest,
) {
    const api: unknown = JSON.parse(
        await readFile(join(packageDirectory, manifest.api), 'utf8'),
    )
    return checkDeclaredExtensions(manifest, api)
}

export function checkDeclaredExtensions(manifest: AppManifest, api: unknown) {
    const declared: unknown =
        api !== null &&
        typeof api === 'object' &&
        'x-rentnerproxy-extensions' in api
            ? api['x-rentnerproxy-extensions']
            : undefined
    if (
        declared !== undefined &&
        Buffer.byteLength(JSON.stringify(declared)) > maxExtensionBytes
    ) {
        throw new Error(
            'Candidate UI extensions exceed the 8 KiB the platform reads',
        )
    }
    try {
        return checkUiExtensions(manifest, api)
    } catch (error) {
        if (error instanceof ContractError) {
            throw new Error(
                'Candidate UI extensions do not match the extension catalog: ' +
                    error.message,
                { cause: error },
            )
        }
        throw error
    }
}
