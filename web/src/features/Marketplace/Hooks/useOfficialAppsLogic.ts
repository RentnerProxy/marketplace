import { useState, type SubmitEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { z } from 'zod'
import { getOfficialAppsHandler, setOfficialAppHandler } from '../middleware.ts'
import { officialAppInput } from '../validation.ts'
import { useSubmissionFeedback } from './useSubmissionFeedback.ts'

export function useOfficialAppsLogic(
    userId: string,
    appId: string,
    onAssignmentChange?: () => Promise<void>,
) {
    const [claimId, setClaimId] = useState('')
    const client = useQueryClient()
    const key = ['marketplace-official-apps', userId]
    const feedback = useSubmissionFeedback()
    const apps = useQuery({
        queryKey: key,
        queryFn: ({ signal }) => getOfficialAppsHandler({ signal }),
    })
    const assignment = apps.data?.find((entry) => entry.appId === appId)
    const mutation = useMutation({
        mutationFn: (data: z.output<typeof officialAppInput>) =>
            setOfficialAppHandler({ data }),
        onSuccess: async (changed) => {
            client.setQueryData<NonNullable<typeof apps.data>>(
                key,
                (previous) =>
                    previous?.map((entry) =>
                        entry.appId === changed.appId ? changed : entry,
                    ),
            )
            setClaimId('')
            await Promise.all([
                client.invalidateQueries({ queryKey: key }),
                onAssignmentChange?.(),
            ])
            feedback.success('namespace')
        },
        onError: async (error) => {
            feedback.error(error)
            await apps.refetch()
        },
    })
    const pending = mutation.isPending || apps.isFetching
    const canChange = Boolean(
        assignment &&
        !apps.isError &&
        !pending &&
        claimId.trim() &&
        claimId.trim() !== assignment.claimId,
    )
    const canRemove = Boolean(assignment?.claimId && !apps.isError && !pending)

    function submit(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        const remove =
            event.nativeEvent.submitter?.getAttribute('value') === 'remove'
        if (!assignment || (remove ? !canRemove : !canChange)) return
        const input = officialAppInput.safeParse({
            appId,
            claimId: remove ? null : claimId.trim(),
            revision: assignment.revision,
        })
        if (!input.success) {
            feedback.error(new Error('invalidInput'))
            return
        }
        mutation.mutate(input.data)
    }

    return {
        state: {
            claimId,
            assignment,
            isPending: apps.isPending,
            isError: apps.isError,
            pending,
            canChange,
            canRemove,
        },
        setter: { setClaimId },
        handler: { submit },
    }
}
