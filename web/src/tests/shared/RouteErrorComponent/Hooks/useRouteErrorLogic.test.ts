import * as actualRouter from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
    hookReact,
    renderHook,
    resetHooks,
    runEffects,
} from '@/tests/layouts/hook-harness.ts'
import {
    restoreTestGlobals,
    stubTestGlobal,
} from '@/tests/shared/bunTestStubs.ts'

const routerExports = { ...actualRouter }
let routerForHook: Pick<actualRouter.AnyRouter, 'state' | 'invalidate'>
const toast = mock()
const reload = mock()
const writeText = mock(async (_value: string) => {})
let resetCopied: (() => void) | undefined
const timeout = mock((callback: () => void, milliseconds: number) => {
    resetCopied = callback
    expect(milliseconds).toBe(2000)
})
const originalDev = process.env.DEV
const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    'navigator',
)
mock.module('react', () => hookReact)
mock.module('@tanstack/react-router', () => ({
    ...routerExports,
    useRouter: () => routerForHook,
}))
mock.module('@/shared/Errors/toastAppError.ts', () => ({
    toastAppError: toast,
}))
const { default: useRouteErrorLogic } =
    await import('@/shared/RouteErrorComponent/Hooks/useRouteErrorLogic.ts')
const props = {
    error: new Error('Synthetic private detail'),
    reset: mock(),
    info: { componentStack: 'ComponentStack' },
}

beforeEach(() => {
    resetHooks()
    props.reset.mockClear()
    routerForHook = routerExports.createRouter({
        routeTree: routerExports.createRootRoute(),
        history: routerExports.createMemoryHistory(),
        isServer: true,
    })
    toast.mockClear()
    reload.mockClear()
    writeText.mockReset().mockResolvedValue(undefined)
    resetCopied = undefined
    stubTestGlobal('window', { location: { reload }, setTimeout: timeout })
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText } },
    })
    delete process.env.DEV
})
afterEach(() => {
    restoreTestGlobals()
    if (originalNavigator)
        Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
    if (originalDev === undefined) delete process.env.DEV
    else process.env.DEV = originalDev
})

describe('Route error recovery logic', () => {
    it('retries a failing beforeLoad and lets the replacement match reset its boundary', async () => {
        const retryReady = Promise.withResolvers<void>()
        const beforeLoad = mock(async () => {
            if (beforeLoad.mock.calls.length === 1) throw props.error
            await retryReady.promise
        })
        const cachedLoader = mock(() => 'Cached data')
        const root = routerExports.createRootRoute()
        const cachedRoute = routerExports.createRoute({
            getParentRoute: () => root,
            path: '/cached',
            staleTime: Infinity,
            loader: cachedLoader,
        })
        const protectedRoute = routerExports.createRoute({
            getParentRoute: () => root,
            path: '/protected',
            beforeLoad,
            loader: () => 'Protected data',
        })
        const history = routerExports.createMemoryHistory({
            initialEntries: ['/cached'],
        })
        const router = routerExports.createRouter({
            routeTree: root.addChildren([cachedRoute, protectedRoute]),
            history,
            isServer: false,
        })
        routerForHook = router
        await router.load()
        history.push('/protected')
        await router.load()
        const failedMatch = router.state.matches.at(-1)
        expect(failedMatch).toMatchObject({
            status: 'error',
            error: props.error,
        })

        const retry = renderHook(() =>
            useRouteErrorLogic(props),
        ).handler.handleRetry()
        expect(
            renderHook(() => useRouteErrorLogic(props)).state.isRetrying,
        ).toBe(true)
        retryReady.resolve()
        await retry
        const recoveredMatch = router.state.matches.at(-1)
        expect(recoveredMatch).toMatchObject({
            status: 'success',
            loaderData: 'Protected data',
        })
        expect(beforeLoad).toHaveBeenCalledTimes(2)
        expect(
            routerExports.CatchBoundary.getDerivedStateFromProps(
                { getResetKey: () => recoveredMatch },
                { error: [props.error], resetKey: failedMatch },
            ),
        ).toEqual({ error: 0, resetKey: recoveredMatch })
        expect(
            renderHook(() => useRouteErrorLogic(props)).state.isRetrying,
        ).toBe(false)
        expect(props.reset).not.toHaveBeenCalled()
        expect(reload).not.toHaveBeenCalled()
        history.push('/cached')
        await router.load()
        expect(cachedLoader).toHaveBeenCalledTimes(1)
    })

    it('restores the retry control and reports a safe error if invalidation rejects', async () => {
        routerForHook.invalidate = mock(async () => {
            throw new Error('Private retry detail')
        })
        const retry = renderHook(() => useRouteErrorLogic(props)).handler
        await expect(retry.handleRetry()).resolves.toBeUndefined()
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Die Anfrage konnte nicht verarbeitet werden.',
            }),
        )
        expect(
            renderHook(() => useRouteErrorLogic(props)).state.isRetrying,
        ).toBe(false)
        expect(reload).not.toHaveBeenCalled()
    })

    it('uses a safe production toast, toggles diagnostics and reloads through its explicit action', () => {
        const logic = renderHook(() => useRouteErrorLogic(props))
        runEffects()()
        expect(toast).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Die Anfrage konnte nicht verarbeitet werden.',
            }),
        )
        logic.setter.setIsTechnicalDetailsOpen(true)
        expect(
            renderHook(() => useRouteErrorLogic(props)).state
                .isTechnicalDetailsOpen,
        ).toBe(true)
        logic.handler.handleReload()
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('copies development diagnostics, resets feedback after the timeout and handles denied clipboard access', async () => {
        process.env.DEV = 'true'
        const logic = renderHook(() => useRouteErrorLogic(props))
        runEffects()()
        expect(toast).toHaveBeenCalledWith(props.error)
        await logic.handler.handleCopyTechnicalDetails()
        expect(writeText).toHaveBeenCalledWith(
            logic.state.details.technicalDetails,
        )
        expect(renderHook(() => useRouteErrorLogic(props)).state.copied).toBe(
            true,
        )
        expect(resetCopied).toBeDefined()
        resetCopied?.()
        expect(renderHook(() => useRouteErrorLogic(props)).state.copied).toBe(
            false,
        )
        writeText.mockRejectedValue(new Error('Clipboard denied'))
        await logic.handler.handleCopyTechnicalDetails()
        expect(renderHook(() => useRouteErrorLogic(props)).state.copied).toBe(
            false,
        )
    })
})
