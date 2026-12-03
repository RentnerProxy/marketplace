import { createFileRoute, redirect } from '@tanstack/react-router'
import DeveloperSubmissions from '@/features/Marketplace/DeveloperSubmissions.tsx'
import { canAssignMarketplaceNamespace } from '@/lib/Marketplace/accountAccess.ts'
import { hasSuperUserPermission } from '@/lib/Permissions/permissions.ts'
import { requireAuthenticatedRoute } from '@/lib/Routes/routeGuards.ts'
import { RouteErrorComponent } from '@/shared/RouteErrorComponent/RouteErrorComponent.tsx'

export const Route = createFileRoute('/_authenticated/user/app-submissions')({
    beforeLoad: async () => {
        const session = await requireAuthenticatedRoute()
        if (!session.user || !session.canSubmitMarketplaceApps)
            throw redirect({ to: '/apps' })
        return {
            actorId: session.user.id,
            canAssignOfficial: canAssignMarketplaceNamespace(
                session.user.accountType,
                session.permissions,
            ),
            showOfficialProof:
                session.user.accountType === 'staff' &&
                hasSuperUserPermission(session.permissions),
        }
    },
    component: SubmissionsRoute,
    errorComponent: RouteErrorComponent,
})

function SubmissionsRoute() {
    const { actorId, canAssignOfficial, showOfficialProof } =
        Route.useRouteContext()
    return (
        <DeveloperSubmissions
            userId={actorId}
            canAssignOfficial={canAssignOfficial}
            showOfficialProof={showOfficialProof}
        />
    )
}
