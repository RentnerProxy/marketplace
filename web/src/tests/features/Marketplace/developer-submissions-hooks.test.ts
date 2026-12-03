import { beforeEach, describe, expect, it, vi } from 'bun:test'
import {
    hookReact,
    renderHook,
    resetHooks,
} from '@/tests/layouts/hook-harness.ts'

type MutationOptions<Input> = {
    mutationFn: (input: Input) => Promise<unknown>
    onSuccess: (result: unknown) => Promise<unknown>
    onError: (error: unknown) => unknown
}

type QueryOptions = {
    queryKey: unknown[]
    queryFn: (context: { signal: AbortSignal }) => Promise<unknown>
    enabled?: boolean
    retry?: boolean
    refetchOnWindowFocus?: boolean
    refetchOnReconnect?: boolean
    refetchInterval?: number
}

const pending: Array<Promise<unknown>> = []
const toastSuccess = vi.fn()
const toastError = vi.fn()
const refetch = vi.fn(async (_queryKey: unknown[]) => {})
const refetchQueries = vi.fn(
    async (_filters: { queryKey: unknown[]; type: 'active' }) => {},
)
const removeQueries = vi.fn(
    (_filters: { queryKey: unknown[]; type: 'inactive' }) => {},
)
const handlers = {
    createSubmissionHandler: vi.fn(async (_input: unknown) => ({})),
    getFirstReleaseChoicesHandler: vi.fn(async (_input: unknown) => ({})),
    getFirstReleaseSourceHandler: vi.fn(async (_input: unknown) => ({})),
    getRepositoryClaimsHandler: vi.fn(async () => ({})),
    requestRepositoryClaimHandler: vi.fn(async (_input: unknown) => ({
        id: claimId,
    })),
}
const claimId = '019f72d1-dc60-7040-bdac-9e201573f001'
const otherClaim = '019f72d1-dc60-7040-bdac-9e201573f002'
const commit = '83b4e801d09e7c1a25e80c151ad8af8c70a7dfa7'
const newest = { id: '98', version: '1.2.0', tag: 'v1.2.0' }
const first = { id: '9', version: '1.1.0', tag: 'v1.1.0' }
const monitor = {
    path: 'apps/monitoring',
    appId: 'publisher.monitoring',
    version: first.version,
    publisherName: 'Publisher',
    display: { name: 'Monitoring', summary: 'Watch outages.', license: 'MIT' },
    isPublished: false,
    officialAssigned: false,
    canAssignOfficial: false,
}
const claims = {
    buildsEnabled: true,
    claims: [
        { id: claimId, repository: 'Publisher/my-apps' },
        { id: otherClaim, repository: 'Publisher/more-apps' },
    ],
}

const queries = new Map<string, QueryOptions>()
const cache = new Map<string, unknown>()

vi.mock('react', () => hookReact)
vi.mock('@tanstack/react-query', () => ({
    queryOptions: (options: unknown) => options,
    useQuery(options: QueryOptions) {
        const name =
            options.queryKey[0] === 'marketplace-claims'
                ? 'claims'
                : options.queryKey[4] === 'choices'
                  ? 'choices'
                  : options.queryKey.length === 6
                    ? 'release'
                    : 'module'
        queries.set(name, options)
        const result = cache.get(JSON.stringify(options.queryKey))
        return {
            data: result instanceof Error ? undefined : result,
            error: result instanceof Error ? result : null,
            isError: result instanceof Error,
            isFetching: options.enabled && result === undefined,
            isPending: result === undefined,
            isSuccess: result !== undefined && !(result instanceof Error),
            refetch: () => refetch(options.queryKey),
        }
    },
    useQueryClient: () => ({
        invalidateQueries: vi.fn(async () => {}),
        refetchQueries,
        removeQueries,
    }),
    useMutation: <Input>(options: MutationOptions<Input>) => ({
        isPending: false,
        mutate(input: Input) {
            pending.push(
                options
                    .mutationFn(input)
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

function render(area: 'user' | 'admin' = 'user') {
    return renderHook(() => useDeveloperSubmissionsLogic('dev-1', area))
}

function setResult(query: string, data: unknown) {
    const options = queries.get(query)
    if (!options) throw Error('Missing query: ' + query)
    cache.set(JSON.stringify(options.queryKey), data)
}

const submitEvent = { preventDefault() {} } as never

async function submit(area: 'user' | 'admin' = 'user') {
    render(area).handler.submitCandidate(submitEvent)
    await Promise.all(pending.splice(0))
}

function checkRelease(module: typeof monitor | null = monitor) {
    render().handler.handleCheckRepository()
    render()
    setResult('choices', [first])
    render()
    setResult('release', {
        commit,
        tag: first.tag,
        version: first.version,
        module,
        modulePaths: [monitor.path],
    })
}

beforeEach(() => {
    resetHooks()
    vi.clearAllMocks()
    pending.length = 0
    queries.clear()
    cache.clear()
    render()
    setResult('claims', claims)
})

describe('first release submission logic', () => {
    it('checks on demand, defaults to the first release, and discards results on repository change', async () => {
        render()
        expect(queries.get('choices')?.enabled).toBe(false)
        expect(queries.get('release')?.enabled).toBe(false)
        render().handler.handleCheckRepository()
        expect(render().state.checkPending).toBe(true)

        const signal = new AbortController().signal
        const options = queries.get('choices')
        await options?.queryFn({ signal })
        expect(options).toMatchObject({
            enabled: true,
            retry: false,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
        })
        expect(options?.refetchInterval).toBeUndefined()
        expect(handlers.getFirstReleaseChoicesHandler).toHaveBeenCalledWith({
            data: { claimId },
            signal,
        })

        setResult('choices', [newest, first])
        expect(render().state.releaseId).toBe(newest.id)
        await queries.get('release')?.queryFn({ signal })
        expect(handlers.getFirstReleaseSourceHandler).toHaveBeenCalledWith({
            data: { claimId, releaseId: newest.id },
            signal,
        })
        render().handler.handleRepositoryChange(otherClaim)
        const { state } = render()
        expect(state.claimId).toBe(otherClaim)
        expect(state.releaseId).toBe('')
        expect(queries.get('choices')?.enabled).toBe(false)
    })

    it('refreshes proof and choices after a proof failure', () => {
        render().handler.handleCheckRepository()
        render()
        const previous = queries.get('choices')?.queryKey
        setResult('choices', new Error('ownershipChanged'))
        expect(render().state.discoveryError).toBe(
            'submissions.firstRelease.proofMissing',
        )
        render().handler.handleCheckRepository()
        expect(render().state.discoveryError).toBeNull()
        expect(queries.get('choices')?.queryKey).not.toEqual(previous)
    })

    it('submits only the selected module coordinates with the same request ID on retry', async () => {
        checkRelease(null)
        render()
        setResult('release', {
            commit,
            module: null,
            modulePaths: [monitor.path, 'apps/dns'],
        })
        const { handler, state } = render()
        expect(state.canSubmit).toBe(false)
        expect(state.moduleOptions).toHaveLength(2)
        handler.handlePathChange(monitor.path)
        expect(render().state.modulePath).toBe(monitor.path)
        const signal = new AbortController().signal
        await queries.get('module')?.queryFn({ signal })
        expect(handlers.getFirstReleaseSourceHandler).toHaveBeenCalledWith({
            data: {
                claimId,
                releaseId: first.id,
                path: monitor.path,
                expectedCommit: commit,
            },
            signal,
        })
        setResult('module', { commit, module: monitor })
        handlers.createSubmissionHandler.mockRejectedValueOnce(
            new Error('submissionConflict'),
        )
        await submit()
        await submit()
        expect(handlers.createSubmissionHandler).toHaveBeenCalledTimes(2)
        expect(handlers.createSubmissionHandler.mock.calls[0]).toEqual(
            handlers.createSubmissionHandler.mock.calls[1],
        )
        expect(handlers.createSubmissionHandler).toHaveBeenLastCalledWith({
            data: {
                requestId: expect.any(String),
                claimId,
                releaseId: first.id,
                path: monitor.path,
                commit,
                official: false,
            },
        })
        expect(toastSuccess).toHaveBeenCalledWith(
            'submissions.feedback.submit',
            { title: 'submissions.title' },
        )
    })

    it('disables published apps and requires explicit official marking on the admin page', async () => {
        checkRelease({ ...monitor, isPublished: true })
        expect(render().state.module?.isPublished).toBe(true)
        await submit()
        expect(handlers.createSubmissionHandler).not.toHaveBeenCalled()

        setResult('release', {
            commit,
            module: {
                ...monitor,
                appId: 'rentnerproxy.monitoring',
                canAssignOfficial: true,
            },
        })
        expect(render().state.canAssign).toBe(false)
        expect(render().state.canSubmit).toBe(false)
        expect(render('admin').state.canAssign).toBe(true)
        expect(render('admin').state.canSubmit).toBe(false)
        render('admin').setter.setOfficial(true)
        expect(render('admin').state.canSubmit).toBe(true)
        await submit('admin')
        expect(handlers.createSubmissionHandler).toHaveBeenCalledWith({
            data: expect.objectContaining({ official: true }),
        })
    })

    it('reuses the request ID after refreshing a successfully assigned repository', async () => {
        const officialModule = {
            ...monitor,
            appId: 'rentnerproxy.monitoring',
            canAssignOfficial: true,
        }
        checkRelease(officialModule)
        render('admin').setter.setOfficial(true)
        handlers.createSubmissionHandler.mockRejectedValueOnce(
            new Error('error'),
        )
        await submit('admin')

        checkRelease({
            ...officialModule,
            officialAssigned: true,
            canAssignOfficial: false,
        })
        await submit('admin')
        const [firstRequest, retryRequest] =
            handlers.createSubmissionHandler.mock.calls
        expect(firstRequest?.[0]).toMatchObject({
            data: { official: true, requestId: expect.any(String) },
        })
        const request = firstRequest?.[0] as
            { data: { requestId: string } } | undefined
        const requestId = request?.data.requestId
        expect(retryRequest?.[0]).toMatchObject({
            data: { official: false, requestId },
        })
    })

    it('refreshes active previews and discards inactive previews after an assignment changes', async () => {
        checkRelease(null)
        render('admin').handler.handlePathChange(monitor.path)
        render('admin')
        setResult('module', {
            commit,
            module: {
                ...monitor,
                appId: 'rentnerproxy.monitoring',
                canManageOfficialAssignment: true,
            },
        })
        const { state, handler } = render('admin')
        expect(state.canSubmit).toBe(false)
        await handler.handleAssignmentChange()
        const queryKey = queries.get('release')?.queryKey.slice(0, -1)
        expect(removeQueries).toHaveBeenCalledWith({
            queryKey,
            type: 'inactive',
        })
        expect(refetchQueries).toHaveBeenCalledWith({
            queryKey,
            type: 'active',
        })
        expect(refetch).not.toHaveBeenCalled()
        expect(render('admin').state.modulePath).toBe(monitor.path)
    })

    it('clears a module selection when a refreshed release points to a different commit', () => {
        checkRelease(null)
        render().handler.handlePathChange(monitor.path)
        render()
        setResult('module', new Error('releaseChanged'))
        expect(render().state.discoveryError).toBe(
            'submissions.feedback.releaseChanged',
        )
        expect(render().state.canSubmit).toBe(false)

        setResult('release', {
            commit: 'a'.repeat(40),
            module: null,
            modulePaths: ['apps/dns', 'apps/docker'],
        })
        expect(render().state.modulePath).toBe('')
        expect(render().state.moduleOptions.map(({ value }) => value)).toEqual([
            'apps/dns',
            'apps/docker',
        ])
        expect(queries.get('module')?.enabled).toBe(false)
    })
})
