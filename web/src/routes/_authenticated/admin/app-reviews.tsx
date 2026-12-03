import { createFileRoute, redirect } from '@tanstack/react-router'
import { SubmissionQueue } from '@/features/Marketplace/Components/SubmissionQueue/index.tsx'
import { canAssignMarketplaceNamespace } from '@/lib/Marketplace/accountAccess.ts'
import { requireAuthenticatedRoute } from '@/lib/Routes/routeGuards.ts'
import { RouteErrorComponent } from '@/shared/RouteErrorComponent/RouteErrorComponent.tsx'

export const Route = createFileRoute('/_authenticated/admin/app-reviews')({
    beforeLoad: async () => {
        const session = await requireAuthenticatedRoute()
        if (!session.user) throw redirect({ to: '/login' })
        return {
            actorId: session.user.id,
            canAssignOfficial: canAssignMarketplaceNamespace(
                session.user.accountType,
                session.permissions,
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
