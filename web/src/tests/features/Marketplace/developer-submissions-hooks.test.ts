import { beforeEach, describe, expect, it, vi } from 'bun:test'
import {
    hookReact,
    renderHook,
    resetHooks,
} from '@/tests/layouts/hook-harness.ts'

type MutationOptions = {
    mutationFn: () => Promise<unknown>
    onSuccess: (result: unknown) => Promise<unknown>
    onError: (error: unknown) => unknown
}

const pending: Array<Promise<unknown>> = []
const toastSuccess = vi.fn()
const toastError = vi.fn()
const handlers = {
    createSubmissionHandler: vi.fn(async (_input: unknown) => ({})),
    getRepositoryClaimsHandler: vi.fn(async () => ({})),
    requestRepositoryClaimHandler: vi.fn(async (_input: unknown) => ({})),
}
const claimId = '019f72d1-dc60-7040-bdac-9e201573f001'

vi.mock('react', () => hookReact)
vi.mock('@tanstack/react-query', () => ({
    queryOptions: (options: unknown) => options,
    useQuery: () => ({
        data: {
            buildsEnabled: true,
            claims: [
                { id: claimId, repository: 'RentnerProxy/app-monitoring' },
            ],
        },
        isPending: false,
        isError: false,
    }),
    useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
    useMutation: (options: MutationOptions) => ({
        isPending: false,
        mutate() {
            pending.push(
                options
                    .mutationFn()
                    .then((result) => options.onSuccess(result))
                    .catch((error: unknown) => options.onError(error)),
            )
        },
    }),
}))
vi.mock('@rentnerkev/toasts', () => ({
    toast: { success: toastSuccess, error: toastError },
}))
vi.mock('@/language/useTranslationStore.ts', () => ({
    default: () => ({ language: 'en', t: (key: string) => key }),
}))
vi.mock('@/features/Marketplace/middleware.ts', () => handlers)

const { useDeveloperSubmissionsLogic } =
    await import('@/features/Marketplace/Hooks/useDeveloperSubmissionsLogic.ts')

type FieldName = Parameters<
    ReturnType<typeof useDeveloperSubmissionsLogic>['setter']['setField']
>[0]

// The values of Monitoring 1.1.0 as a developer copies them, with what the copy brings along.
const pasted: Record<FieldName, string> = {
    commit: ' 83B4E801D09E7C1A25E80C151AD8AF8C70A7DFA7\t',
    path: '. ',
    appId: 'rentnerproxy.monitoring ',
    version: '\t1.1.0',
    publisherName: 'RentnerProxy ',
    name: 'Monitoring ',
    summary: 'Watch the availability of your proxy hosts and record outages.\n',
    license: ' MIT\t',
    configSchema: ' ',
}

function render() {
    return renderHook(() => useDeveloperSubmissionsLogic('dev-1'))
}

function fill(values: Partial<Record<FieldName, string>>) {
    for (const [name, value] of Object.entries(values))
        render().setter.setField(name as FieldName, value)
}

async function submit() {
    render().handler.submitCandidate({ preventDefault() {} } as never)
    await Promise.all(pending.splice(0))
}

function invalidFields() {
    return render()
        .state.fields.filter(({ invalid }) => invalid)
        .map(({ name }) => name)
}

beforeEach(() => {
    resetHooks()
    vi.clearAllMocks()
    pending.length = 0
})

describe('developer submission logic', () => {
    it('rejects a pasted commit with extra hex characters after trimming', async () => {
        fill({ ...pasted, commit: ' ' + 'a'.repeat(41) + ' ' })
        await submit()

        expect(handlers.createSubmissionHandler).not.toHaveBeenCalled()
        expect(invalidFields()).toEqual(['commit'])
    })

    it('drops the spaces, tabs and line breaks a copied value brings at its ends', async () => {
        fill(pasted)
        await submit()

        expect(handlers.createSubmissionHandler).toHaveBeenCalledTimes(1)
        const [{ data }] = handlers.createSubmissionHandler.mock.calls[0] as [
            { data: Record<string, unknown> },
        ]
        expect(data).toMatchObject({
            claimId,
            commit: '83b4e801d09e7c1a25e80c151ad8af8c70a7dfa7',
            path: '.',
            appId: 'rentnerproxy.monitoring',
            version: '1.1.0',
            publisherName: 'RentnerProxy',
            display: {
                name: 'Monitoring',
                summary:
                    'Watch the availability of your proxy hosts and record outages.',
                license: 'MIT',
            },
            targets: ['linux-amd64', 'linux-arm64'],
        })
        expect(data).not.toHaveProperty('configSchema')
        expect(toastSuccess).toHaveBeenCalledWith(
            'submissions.feedback.submit',
            { title: 'submissions.title' },
        )
        expect(invalidFields()).toEqual([])
    })

    it('marks only the fields that do not fit and sends nothing', async () => {
        fill({ ...pasted, version: 'v1.1', license: 'MIT License' })
        await submit()

        expect(handlers.createSubmissionHandler).not.toHaveBeenCalled()
        expect(toastError).toHaveBeenCalledWith(
            'submissions.feedback.invalidInput',
            { title: 'submissions.actionFailed' },
        )
        expect(invalidFields()).toEqual(['version', 'license'])

        // Editing a marked field clears its mark; the other one stays until it is fixed.
        fill({ version: '1.1.0' })
        expect(invalidFields()).toEqual(['license'])
        fill({ license: 'MIT' })
        await submit()
        expect(handlers.createSubmissionHandler).toHaveBeenCalledTimes(1)
        expect(invalidFields()).toEqual([])
    })
})
