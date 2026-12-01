import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppManifest } from '@rentnerproxy/app-contracts'
import { runAppPipeline } from '../../native-tools.ts'
import { rustHosts, rustToolchainBin } from './candidate-builder.ts'
import {
    attach,
    bindReadOnly,
    type SandboxOptions,
    withSandbox,
} from './sandbox-docker.ts'
import { cargoLockPath } from './source.ts'

export const crateFetchLimits = {
    memoryMiB: 1024,
    processLimit: 64,
    workMiB: 1024,
    timeout: 180_000,
    archiveBytes: 512 * 1024 * 1024,
}

/** Shell lines that check the submitted tree's lock against the admitted hash. */
export function admittedCargoLock(sha256: string) {
    return [
        'test -d core && test ! -L core',
        `test -f ${cargoLockPath} && test ! -L ${cargoLockPath}`,
        `printf '%s  %s\\n' '${sha256}' ${cargoLockPath} | /usr/bin/sha256sum --check --status || exit 65`,
    ]
}

/**
 * The networked container sees only the prepared Cargo inputs.
 */
export function crateFetchCommand(
    target: AppManifest['target'],
    lockSha256: string,
) {
    return [
        `PATH=${rustToolchainBin}:/usr/local/bin:/usr/bin:/bin`,
        'CARGO_HOME=/work/cargo-home',
        '/bin/sh',
        '-ceu',
        [
            'mkdir /work/cargo-home',
            'cd /candidate-cargo-input',
            ...admittedCargoLock(lockSha256),
            'cd core',
            'test "$(cargo locate-project --workspace --message-format plain)" = /candidate-cargo-input/core/Cargo.toml || exit 65',
            `cargo fetch --locked --target ${rustHosts[target]} >&2`,
            'cd /work',
            'exec /usr/bin/tar --exclude=cargo-home/registry/src -cf - cargo-home',
        ].join('\n'),
    ]
}

async function runCrateFetch(sandbox: SandboxOptions, path: string) {
    await withSandbox(sandbox, (name) =>
        attach(['start', '--attach', name], {
            operation: 'Locked candidate crate fetch',
            timeout: crateFetchLimits.timeout,
            archive: { path, maxBytes: crateFetchLimits.archiveBytes },
        }),
    )
}

export async function fetchCrates(
    options: {
        sourceArchive: string
        work: string
        target: AppManifest['target']
        image: string
        lockSha256: string
    },
    runSandbox = runCrateFetch,
) {
    const staged = join(options.work, 'cargo-input')
    await runAppPipeline<null>('stage-cargo-fetch', {
        archivePath: options.sourceArchive,
        outputDirectory: staged,
        lockSha256: options.lockSha256,
    })
    const path = join(options.work, 'cargo-home.tar')
    await runSandbox(
        {
            target: options.target,
            image: options.image,
            network: 'bridge',
            memoryMiB: crateFetchLimits.memoryMiB,
            processLimit: crateFetchLimits.processLimit,
            mounts: [
                ...bindReadOnly(staged, '/candidate-cargo-input'),
                '--tmpfs',
                '/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777',
                '--tmpfs',
                `/work:rw,nosuid,nodev,noexec,size=${crateFetchLimits.workMiB}m,uid=21001,gid=21004,mode=0700`,
            ],
            command: crateFetchCommand(options.target, options.lockSha256),
        },
        path,
    )
    await chmod(path, 0o444)
    return path
}
