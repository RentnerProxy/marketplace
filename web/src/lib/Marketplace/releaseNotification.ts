import { githubId } from '@rentnerproxy/app-contracts/schemas'
import { z } from 'zod'

export const releaseNotificationPath = '/api/marketplace/v1/release-events'
export const releaseNotificationAudience = 'rentnerproxy-marketplace-release'

export const releaseNotificationRequest = z.strictObject({
    registrationId: z.uuid(),
    releaseId: githubId,
})
