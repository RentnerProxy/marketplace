import { createFileRoute, notFound, redirect } from '@tanstack/react-router'
import { storeAppInputSchema } from '@/features/AppStore/validation.ts'

export const Route = createFileRoute(
    '/_authenticated/admin/app-submissions_/$appId',
)({
    beforeLoad: function ({ params }) {
        if (!storeAppInputSchema.safeParse(params).success) throw notFound()
        throw redirect({
            to: '/user/app-submissions/$appId',
            params: { appId: params.appId },
            replace: true,
        })
    },
})
