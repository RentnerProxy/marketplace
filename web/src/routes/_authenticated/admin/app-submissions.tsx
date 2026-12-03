import { createFileRoute, redirect } from '@tanstack/react-router'
import DeveloperSubmissions from '@/features/Marketplace/DeveloperSubmissions.tsx'
import { requireAuthenticatedRoute } from '@/lib/Routes/routeGuards.ts'
import { RouteErrorComponent } from '@/shared/RouteErrorComponent/RouteErrorComponent.tsx'

export const Route = createFileRoute('/_authenticated/admin/app-submissions')({
    beforeLoad: async () => {
        const session = await requireAuthenticatedRoute()
        if (!session.user) throw redirect({ to: '/login' })
        return { actorId: session.user.id }
    },
    component: () => (
        <DeveloperSubmissions
            area="admin"
            userId={Route.useRouteContext().actorId}
        />
    ),
    errorComponent: RouteErrorComponent,
})
