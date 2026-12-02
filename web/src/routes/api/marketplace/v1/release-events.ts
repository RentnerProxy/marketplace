import { createFileRoute } from '@tanstack/react-router'
import { handleReleaseNotificationRequest } from '@/server/Marketplace/Submissions/release-notification-http.service.ts'

export const Route = createFileRoute('/api/marketplace/v1/release-events')({
    server: { handlers: { POST: handleReleaseNotificationRequest } },
})
