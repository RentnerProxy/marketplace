import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/admin/app-submissions')({
    beforeLoad: () => {
        throw redirect({ to: '/user/app-submissions', replace: true })
    },
})
