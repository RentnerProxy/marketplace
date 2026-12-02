import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
    classifyRun,
    readCandidateContext,
    requireDriverCheckout,
    writeWorkflowOutputs,
} from '../../../../../.github/scripts/ci/app-candidates/context.ts'
import {
    checkSourceTree,
    sourceRequest,
} from '../../../../../.github/scripts/ci/app-candidates/source.ts'

const commit = 'a'.repeat(40)
const repository = 'RentnerProxy/marketplace'
const candidateWorkflow =
    repository + '/.github/workflows/app-candidate-review.yml@refs/heads/main'
const directRun = {
    callerRepository: repository,
    callerWorkflow: candidateWorkflow,
    event: 'workflow_dispatch',
    callerRef: 'refs/heads/main',
    callerSha: commit,
    workflowSha: commit,
    source: { repository: 'example/greeter', commit, path: '.' },
}

describe('app candidate workflow identity', () => {
    test('admits a review candidate from the direct Marketplace main run', () => {
        expect(classifyRun(directRun)).toBe('candidate')
        expect(
            classifyRun({
                ...directRun,
                source: {
                    repository,
                    commit,
                    path: '.github/scripts/ci/fixtures/app-candidate/v1',
                },
            }),
        ).toBe('reference')
    })

    test('limits other workflows, repositories or branches to development', () => {
        for (const run of [
            { ...directRun, callerRepository: 'example/market' },
            {
                ...directRun,
                callerWorkflow:
                    repository + '/.github/workflows/other.yml@refs/heads/main',
            },
            { ...directRun, callerRef: 'refs/heads/test' },
            { ...directRun, workflowSha: 'b'.repeat(40) },
            { ...directRun, event: 'pull_request' },
        ])
            expect(classifyRun(run)).toBe('development')
    })

    test('ties the internal reference to the exact reviewed commit and known module', () => {
        const run = {
            ...directRun,
            callerWorkflow:
                repository +
                '/.github/workflows/app-candidate-reference.yml@refs/pull/1/merge',
            event: 'pull_request',
            source: {
                repository,
                commit,
                path: '.github/scripts/ci/fixtures/app-candidate/v2',
            },
        }
        expect(classifyRun(run)).toBe('reference')
        expect(() =>
            classifyRun({
                ...run,
                source: { ...run.source, commit: 'b'.repeat(40) },
            }),
        ).toThrow()
        expect(() =>
            classifyRun({ ...run, source: { ...run.source, path: '.' } }),
        ).toThrow()
    })

    test('binds the effective workflow commit to its run and attempt', () => {
        const env = {
            SOURCE_REPOSITORY: 'example/greeter',
            SOURCE_COMMIT: commit,
            SOURCE_PATH: '.',
            ARTIFACT_PREFIX: 'greeter',
            DRIVER_REPOSITORY: repository,
            DRIVER_SHA: commit,
            DRIVER_PATH: '.github/workflows/app-candidate.yml',
            GITHUB_REPOSITORY_ID: '500',
            GITHUB_REPOSITORY: repository,
            GITHUB_RUN_ID: '300',
            GITHUB_RUN_ATTEMPT: '2',
            GITHUB_REF: 'refs/heads/main',
            GITHUB_SHA: commit,
            GITHUB_EVENT_NAME: 'workflow_dispatch',
            GITHUB_WORKFLOW_REF: candidateWorkflow,
        }
        expect(readCandidateContext(env).build).toEqual({
            repositoryId: '500',
            workflowCommit: commit,
            workflowPath: '.github/workflows/app-candidate.yml',
            runId: '300',
            attempt: 2,
        })
        expect(() =>
            readCandidateContext({
                ...env,
                DRIVER_REPOSITORY: 'example/market',
            }),
        ).toThrow()
        expect(() =>
            readCandidateContext({ ...env, ARTIFACT_PREFIX: 'path/unsafe' }),
        ).toThrow()
        expect(() =>
            readCandidateContext({
                ...env,
                GITHUB_RUN_ATTEMPT: '9007199254740992',
            }),
        ).toThrow()
    })

    test('requires the exact checked-out workflow revision', async () => {
        const current = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], {
            stdout: 'pipe',
            stderr: 'ignore',
        })
        expect(current.exitCode).toBe(0)
        const sha = current.stdout.toString().trim()
        await expect(requireDriverCheckout(sha)).resolves.toBeUndefined()
        const unrelated = (sha.startsWith('a') ? 'b' : 'a').repeat(40)
        await expect(requireDriverCheckout(unrelated)).rejects.toThrow(
            'Candidate builder checkout differs',
        )
    })

    test('rejects malformed workflow output atomically', async () => {
        const parent = await realpath(tmpdir())
        const directory = await mkdtemp(
            join(parent, 'candidate-workflow-output-'),
        )
        if (!directory.startsWith(parent + sep))
            throw new Error('Unexpected test folder')
        const previous = process.env.GITHUB_OUTPUT
        const file = join(directory, 'outputs')
        process.env.GITHUB_OUTPUT = file
        try {
            await writeWorkflowOutputs({ artifact_key: 'reference-v1-39-2' })
            await expect(
                writeWorkflowOutputs({ candidate_id: 'malformed\nvalue' }),
            ).rejects.toThrow('Invalid candidate workflow output')
            await expect(
                writeWorkflowOutputs({ 'invalid-key': 'value' }),
            ).rejects.toThrow('Invalid candidate workflow output')
            expect(await readFile(file, 'utf8')).toBe(
                'artifact_key=reference-v1-39-2\n',
            )
        } finally {
            if (previous === undefined) delete process.env.GITHUB_OUTPUT
            else process.env.GITHUB_OUTPUT = previous
            await rm(directory, { recursive: true, force: true })
        }
    })

    test('rejects mutable refs and repository or path syntax that could change the source', () => {
        const request = {
            repository: 'example/greeter',
            commit,
            path: 'apps/greeter',
        }
        expect(sourceRequest.safeParse(request).success).toBe(true)
        for (const overrides of [
            { repository: 'example/../greeter' },
            { repository: 'https://github.com/example/greeter' },
            { commit: 'main' },
            { path: '../greeter' },
            { path: 'apps/.git' },
            { path: 'apps//greeter' },
            { path: '/greeter' },
        ])
            expect(
                sourceRequest.safeParse({ ...request, ...overrides }).success,
            ).toBe(false)
    })

    test('requires a complete, bounded list of blobs for the exact source tree', () => {
        const blob = {
            type: 'blob',
            mode: '100644',
            sha: 'b'.repeat(40),
            size: 300,
        }
        const tree = {
            sha: commit,
            truncated: false,
            tree: [blob],
        }
        expect(checkSourceTree(tree, commit)).toEqual([blob.sha])
        for (const candidate of [
            { ...tree, sha: 'b'.repeat(40) },
            { ...tree, truncated: true },
            { ...tree, tree: [{ ...blob, size: undefined }] },
            {
                ...tree,
                tree: [{ ...blob, size: 64 * 1024 * 1024 }],
            },
            { ...tree, tree: [{ ...blob, type: 'commit', mode: '160000' }] },
        ])
            expect(() => checkSourceTree(candidate, commit)).toThrow()
    })

    test('selects unique admitted blob IDs even when thousands of paths share an object', () => {
        const blobs = Array.from({ length: 2000 }, (_, index) => ({
            type: 'blob',
            mode: '100644',
            sha: index.toString(16).padStart(40, '0'),
            size: 120,
        }))
        expect(
            checkSourceTree(
                { sha: commit, truncated: false, tree: [...blobs, ...blobs] },
                commit,
            ),
        ).toEqual(blobs.map(({ sha }) => sha))
    })
})
