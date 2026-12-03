import { createFileRoute, redirect } from '@tanstack/react-router'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { SubmissionQueue } from '@/features/Marketplace/Components/SubmissionQueue/index.tsx'
import { hasPermission } from '@/lib/Permissions/permissions.ts'
import { requireAuthenticatedRoute } from '@/lib/Routes/routeGuards.ts'
import { RouteErrorComponent } from '@/shared/RouteErrorComponent/RouteErrorComponent.tsx'

export const Route = createFileRoute('/_authenticated/admin/app-reviews')({
    beforeLoad: async () => {
        const session = await requireAuthenticatedRoute()
        if (!session.user) throw redirect({ to: '/login' })
        return {
            actorId: session.user.id,
            canAssignOfficial:
                hasPermission(
                    session.permissions,
                    PERMISSIONS.ADMIN_SUPER_USER,
                ) &&
                hasPermission(
                    session.permissions,
                    PERMISSIONS.ADMIN_MARKETPLACE_NAMESPACE,
                ),
        }
    },
    component: ReviewRoute,
    errorComponent: RouteErrorComponent,
})

function ReviewRoute() {
    const { actorId, canAssignOfficial } = Route.useRouteContext()
    return (
        <SubmissionQueue
            mode="review"
            userId={actorId}
            canAssignOfficial={canAssignOfficial}
        />
    )
}
