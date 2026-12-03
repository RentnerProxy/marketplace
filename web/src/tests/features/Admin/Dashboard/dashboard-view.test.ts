import { beforeEach, expect, it, vi } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import {
    query,
    render,
    reset,
} from '../UserManagement/user-management-hooks.test.helpers.ts'

vi.mock('@/features/Admin/Dashboard/middleware.ts', () => ({
    getDashboardHealthHandler: vi.fn(),
}))
vi.mock('@tanstack/react-router', () => ({
    Link: ({ to, children }: { to: string; children: ReactNode }) =>
        createElement('a', { href: to }, children),
}))
import AdminDashboard from '@/features/Admin/Dashboard/index.tsx'

beforeEach(reset)

it('renders a status card for every service with the received service health', () => {
    query.mockImplementation(() => ({
        data: {
            services: {
                webserver: { status: 'running', detail: 'responding' },
                websocket: { status: 'running', detail: 'websocketResponding' },
                worker: { status: 'down', detail: 'heartbeatMissing' },
                postgresql: { status: 'connecting', detail: 'checking' },
                valkey: { status: 'error', detail: 'statusUnavailable' },
                core: {
                    status: 'running',
                    detail: 'coreResponding',
                    runtime: { version: '0.1.0', pid: 123, uptimeSeconds: 10 },
                },
            },
        },
    }))
    const html = renderToStaticMarkup(render(AdminDashboard))
    for (const service of [
        'webserver',
        'websocket',
        'worker',
        'postgresql',
        'valkey',
        'core',
    ])
        expect(html).toContain(`admin.dashboard.services.${service}`)
    for (const status of ['running', 'down', 'connecting', 'error'])
        expect(html).toContain(`admin.dashboard.status.${status}`)
    expect(html.match(/aria-live="polite"/g)).toHaveLength(6)
    expect(html.match(/id="dashboard-group-[^"]+" role="group"/g)).toHaveLength(
        3,
    )
    expect(html.match(/id="dashboard-service-console"/g)).toHaveLength(1)
    expect(html).toContain('admin.dashboard.console.noSelection')
    const groups = {
        application: ['webserver', 'websocket'],
        processing: ['worker', 'core'],
        infrastructure: ['postgresql', 'valkey'],
    }
    for (const [group, services] of Object.entries(groups)) {
        const groupId = `dashboard-group-${group}`
        const markupFromGroup = html.slice(html.indexOf(`id="${groupId}"`))
        const groupMarkup = markupFromGroup.slice(
            0,
            markupFromGroup.indexOf('</div></div>'),
        )
        expect(groupMarkup).toContain(`aria-labelledby="${groupId}-heading"`)
        for (const service of services) {
            expect(groupMarkup).toContain(`service-console-toggle-${service}`)
        }
        expect(groupMarkup.match(/id="service-console-toggle-/g)).toHaveLength(
            2,
        )
    }
})

it('replaces all stale status cards with unavailable indicators when the refresh fails', () => {
    query.mockImplementation(() => ({ isError: true }))
    const html = renderToStaticMarkup(render(AdminDashboard))
    expect(html.match(/admin.dashboard.status.unknown/g)).toHaveLength(6)
    expect(html).not.toContain('admin.dashboard.status.running')
})

it.each([
    [[PERMISSIONS.ADMIN_DASHBOARD], false],
    [[PERMISSIONS.ADMIN_DASHBOARD, PERMISSIONS.ADMIN_SUPER_USER], true],
] as const)(
    'shows the submission link for the allowed dashboard permissions %j',
    (permissions, isVisible) => {
        query.mockImplementation((options) =>
            (options as { queryKey: ReadonlyArray<string> }).queryKey[0] ===
            'session'
                ? { data: { permissions } }
                : {},
        )
        const html = renderToStaticMarkup(render(AdminDashboard))
        expect(html.includes('href="/admin/app-submissions"')).toBe(isVisible)
    },
)
