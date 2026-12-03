import { useState, type SubmitEvent } from 'react'
import { toast } from '@rentnerkev/toasts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CANDIDATE_PIPELINE } from '@/config/submissions.config.ts'
import useTranslationStore from '@/language/useTranslationStore.ts'
import {
    getAppAutoUpdateStatusHandler,
    getDeveloperSubmissionHandler,
    getReviewSubmissionHandler,
    reviewSubmissionHandler,
    revokeSubmissionHandler,
    setAppAutoUpdatesPausedHandler,
    withdrawSubmissionHandler,
} from '../../../middleware.ts'
import { decisionInput, stopInput } from '../../../validation.ts'
import type {
    SubmissionAction,
    SubmissionMode,
} from '../../../Types/components.types.ts'
import { useSubmissionFeedback } from '../../../Hooks/useSubmissionFeedback.ts'

export function useSubmissionDetailsLogic(
    mode: SubmissionMode,
    userId: string,
    id: string,
    canAssignOfficial = false,
) {
    const { language, t } = useTranslationStore()
    const [reason, setReason] = useState('')
    const client = useQueryClient()
    const feedback = useSubmissionFeedback()

    const detail = useQuery({
        queryKey: ['marketplace-submissions', userId, mode, 'detail', id],
        queryFn: ({ signal }) =>
            (mode === 'review'
                ? getReviewSubmissionHandler
                : getDeveloperSubmissionHandler)({
                data: { id },
                signal,
            }),
        refetchInterval: CANDIDATE_PIPELINE.pollMs,
    })
    const current = detail.isError ? undefined : detail.data
    const reviewAppId = mode === 'review' ? current?.request.appId : undefined
    const officialAppId =
        canAssignOfficial &&
        reviewAppId?.startsWith(CANDIDATE_PIPELINE.officialNamespace + '.')
            ? reviewAppId
            : undefined
    const autoUpdateKey = ['marketplace-auto-updates', userId, reviewAppId]
    const autoUpdates = useQuery({
        queryKey: autoUpdateKey,
        enabled: reviewAppId !== undefined,
        queryFn: ({ signal }) =>
            getAppAutoUpdateStatusHandler({
                data: { appId: reviewAppId ?? '' },
                signal,
            }),
        refetchInterval: CANDIDATE_PIPELINE.pollMs,
    })
    const updateStatus =
        reviewAppId && !autoUpdates.isError ? autoUpdates.data : null
    const status = current?.status
    const registrationId =
        mode === 'developer' ? current?.registrationId : undefined
    const canReview =
        mode === 'review' &&
        status === 'awaitingReview' &&
        Boolean(current?.validation)
    const canRevoke =
        mode === 'review' &&
        ['approved', 'publishing', 'published'].includes(status ?? '')
    const canWithdraw =
        mode === 'developer' &&
        [
            'submitted',
            'validating',
            'awaitingReview',
            'approved',
            'publishing',
        ].includes(status ?? '')

    const action = useMutation({
        mutationFn: async ({
            intent,
            submission,
            reason: submittedReason,
        }: SubmissionAction) => {
            const data = {
                id: submission.id,
                revision: submission.revision,
                reason: submittedReason,
            }
            if (intent === 'approve' || intent === 'reject') {
                const parsed = decisionInput.safeParse({
                    ...data,
                    candidateId: submission.validation?.candidate.id,
                    action: intent,
                })
                if (!parsed.success) throw new Error('invalidInput')
                return reviewSubmissionHandler({ data: parsed.data })
            }
            const parsed = stopInput.safeParse(data)
            if (!parsed.success) throw new Error('invalidInput')
            return (
                intent === 'withdraw'
                    ? withdrawSubmissionHandler
                    : revokeSubmissionHandler
            )({ data: parsed.data })
        },
        onSuccess: async (_, { intent }) => {
            setReason('')
            await client.invalidateQueries({
                queryKey: ['marketplace-submissions', userId, mode],
            })
            feedback.success(intent)
        },
        onError: async (error) => {
            feedback.error(error)
            await detail.refetch()
        },
    })

    const updatePause = useMutation({
        mutationFn: (data: { appId: string; paused: boolean }) =>
            setAppAutoUpdatesPausedHandler({ data }),
        onSuccess: async ({ paused }, { appId }) => {
            await client.invalidateQueries({
                queryKey: ['marketplace-auto-updates', userId, appId],
            })
            feedback.success(
                paused ? 'autoUpdatesPaused' : 'autoUpdatesResumed',
            )
        },
        onError: async (error) => {
            feedback.error(error)
            await autoUpdates.refetch()
        },
    })
    const actionPending = action.isPending || updatePause.isPending

    function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        const intent = event.nativeEvent.submitter?.getAttribute('value')
        if (!current || actionPending) return
        if (
            ((intent === 'approve' || intent === 'reject') && canReview) ||
            (intent === 'revoke' && canRevoke) ||
            (intent === 'withdraw' && canWithdraw)
        ) {
            action.mutate({ intent, submission: current, reason })
        }
    }

    function handleToggleAutoUpdates() {
        if (!reviewAppId || !updateStatus || actionPending) return
        updatePause.mutate({ appId: reviewAppId, paused: !updateStatus.paused })
    }

    async function handleCopyRegistrationId() {
        if (!registrationId) return
        const title = t('submissions.releaseNotifications.registrationId')
        try {
            await navigator.clipboard.writeText(registrationId)
            toast.success(t('common.copied'), { title })
        } catch {
            toast.error(t('submissions.releaseNotifications.copyFailed'), {
                title,
            })
        }
    }

    return {
        state: {
            detail: current,
            registrationId,
            isPending: detail.isPending,
            isError: detail.isError,
            reason,
            canReview,
            canRevoke,
            canWithdraw,
            language,
            actionPending,
            officialAppId,
            autoUpdateStatus: updateStatus,
            autoUpdatesError: Boolean(reviewAppId && autoUpdates.isError),
        },
        setter: { setReason },
        handler: {
            handleSubmit,
            handleToggleAutoUpdates,
            handleCopyRegistrationId,
        },
    }
}
