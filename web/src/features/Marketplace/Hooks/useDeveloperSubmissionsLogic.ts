import { useRef, useState, type SubmitEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CANDIDATE_PIPELINE } from '@/config/submissions.config.ts'
import type { TranslationKey } from '@/language/translation.ts'
import { APP_STORE_QUERY_KEY } from '@/lib/AppStore/appStoreQueries.ts'
import {
    createSubmissionHandler,
    getFirstReleaseChoicesHandler,
    getFirstReleaseSourceHandler,
    getRepositoryClaimsHandler,
    requestRepositoryClaimHandler,
} from '../middleware.ts'
import { claimInput } from '../validation.ts'
import type { DeveloperSubmissionsProps } from '../Types/components.types.ts'
import { useSubmissionFeedback } from './useSubmissionFeedback.ts'

const manualDiscovery = {
    staleTime: Infinity,
    retry: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
} as const

function discoveryErrorKey(error: Error | null): TranslationKey | null {
    switch (error?.message) {
        case undefined:
            return null
        case 'ownershipChanged':
            return 'submissions.firstRelease.proofMissing'
        case 'releaseUnavailable':
            return 'submissions.feedback.releaseUnavailable'
        case 'releaseMetadataUnavailable':
            return 'submissions.feedback.releaseMetadataUnavailable'
        case 'releaseChanged':
            return 'submissions.feedback.releaseChanged'
        default:
            return 'submissions.loadError'
    }
}

export function useDeveloperSubmissionsLogic(
    userId: string,
    area: DeveloperSubmissionsProps['area'],
) {
    const client = useQueryClient()
    const [repository, setRepository] = useState('')
    const [selectedClaimId, setClaimId] = useState('')
    const [check, setCheck] = useState<{ claimId: string; id: string } | null>(
        null,
    )
    const [releaseSelection, setReleaseSelection] = useState('')
    const [pathSelection, setPathSelection] = useState<{
        path: string
        commit: string
    }>()
    const [official, setOfficial] = useState(false)
    const attempt = useRef<{ fingerprint: string; id: string }>(null)
    const feedback = useSubmissionFeedback()
    const claimsKey = ['marketplace-claims', userId]
    const claims = useQuery({
        queryKey: claimsKey,
        queryFn: ({ signal }) => getRepositoryClaimsHandler({ signal }),
    })
    const selected =
        claims.data?.claims.find((claim) => claim.id === selectedClaimId) ??
        claims.data?.claims[0]
    const claimId = selected?.id ?? ''

    const checked = Boolean(check && check.claimId === claimId)
    const discoveryKey = [
        'marketplace-first-release',
        userId,
        claimId,
        check?.id,
    ]
    const releases = useQuery({
        ...manualDiscovery,
        queryKey: [...discoveryKey, 'choices'],
        enabled: checked,
        queryFn: ({ signal }) =>
            getFirstReleaseChoicesHandler({ data: { claimId }, signal }),
    })
    const choices = releases.data ?? []
    const releaseId =
        (choices.find(({ id }) => id === releaseSelection) ?? choices[0])?.id ??
        ''
    const hasRelease = checked && releaseId !== ''
    const releaseSourceKey = [...discoveryKey, 'source', releaseId]
    const releaseSource = useQuery({
        ...manualDiscovery,
        queryKey: releaseSourceKey,
        enabled: hasRelease,
        queryFn: ({ signal }) =>
            getFirstReleaseSourceHandler({
                data: { claimId, releaseId },
                signal,
            }),
    })
    const previewCommit = releaseSource.data?.commit
    const path =
        pathSelection?.commit === previewCommit
            ? pathSelection?.path
            : undefined
    const hasModuleSelection = releaseSource.isSuccess && path !== undefined
    const moduleSource = useQuery({
        ...manualDiscovery,
        queryKey: [...releaseSourceKey, path, previewCommit],
        enabled: hasRelease && hasModuleSelection,
        queryFn: ({ signal }) =>
            getFirstReleaseSourceHandler({
                data: {
                    claimId,
                    releaseId,
                    path,
                    expectedCommit: previewCommit,
                },
                signal,
            }),
    })
    const source = hasModuleSelection ? moduleSource : releaseSource
    const module = source.data?.module
    const officialApp = Boolean(
        module?.appId.startsWith(CANDIDATE_PIPELINE.officialNamespace + '.'),
    )
    const needsAssignment = officialApp && !module?.officialAssigned
    const canAssign = Boolean(
        needsAssignment &&
        area === 'admin' &&
        module?.canAssignOfficial &&
        !module.isPublished,
    )
    const sourcePending = hasRelease && source.isPending
    const checkPending = checked && (releases.isFetching || source.isFetching)
    const canSubmit = Boolean(
        checked &&
        !checkPending &&
        !releases.isError &&
        !source.isError &&
        claims.data?.buildsEnabled &&
        module &&
        !module.isPublished &&
        (!needsAssignment || (canAssign && official)),
    )

    function resetRelease() {
        setReleaseSelection('')
        setPathSelection(undefined)
        setOfficial(false)
    }

    function handleRepositoryChange(id: string) {
        setClaimId(id)
        setCheck(null)
        resetRelease()
    }

    const claimMutation = useMutation({
        mutationFn: async () => {
            const parsed = claimInput.safeParse({
                repository: repository.trim(),
            })
            if (!parsed.success) throw new Error('invalidInput')
            return requestRepositoryClaimHandler({ data: parsed.data })
        },
        onSuccess: async (claim) => {
            handleRepositoryChange(claim.id)
            setRepository('')
            await client.invalidateQueries({ queryKey: claimsKey })
            feedback.success('claim')
        },
        onError: feedback.error,
    })

    const submissionMutation = useMutation({
        mutationFn: async () => {
            if (!canSubmit || !source.data || !module)
                throw new Error('invalidInput')
            const request = {
                claimId,
                releaseId,
                path: module.path,
                commit: source.data.commit,
            }
            // The assignment may already exist after a lost response. Identify retries by source.
            const fingerprint = JSON.stringify(request)
            if (attempt.current?.fingerprint !== fingerprint) {
                attempt.current = { fingerprint, id: crypto.randomUUID() }
            }
            return createSubmissionHandler({
                data: {
                    ...request,
                    requestId: attempt.current.id,
                    official: canAssign && official,
                },
            })
        },
        onSuccess: async () => {
            setCheck(null)
            resetRelease()
            attempt.current = null
            await Promise.all([
                client.invalidateQueries({
                    queryKey: ['marketplace-submissions', userId, 'developer'],
                }),
                client.invalidateQueries({ queryKey: APP_STORE_QUERY_KEY }),
            ])
            feedback.success('submit')
        },
        onError: feedback.error,
    })

    const editingDisabled =
        claimMutation.isPending || submissionMutation.isPending

    function submitClaim(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (!editingDisabled) claimMutation.mutate()
    }

    function handleCheckRepository() {
        if (!claimId || editingDisabled || checkPending) return
        resetRelease()
        setCheck({ claimId, id: crypto.randomUUID() })
    }

    function handleReleaseChange(id: string) {
        setReleaseSelection(id)
        setPathSelection(undefined)
        setOfficial(false)
    }

    function handlePathChange(next: string) {
        if (!previewCommit) return
        setPathSelection({ path: next, commit: previewCommit })
        setOfficial(false)
    }

    async function handleAssignmentChange() {
        const queryKey = [...discoveryKey, 'source']
        client.removeQueries({ queryKey, type: 'inactive' })
        await client.refetchQueries({ queryKey, type: 'active' })
    }

    function submitCandidate(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (canSubmit && !editingDisabled) submissionMutation.mutate()
    }

    return {
        state: {
            repository,
            claimsError: claims.isError,
            buildsUnavailable: claims.data?.buildsEnabled === false,
            repositoryOptions: (claims.data?.claims ?? []).map((claim) => ({
                value: claim.id,
                label: claim.repository,
            })),
            claimId,
            selected,
            editingDisabled,
            checked,
            checkPending,
            releasesPending: checked && releases.isPending,
            proofVerified: checked && releases.isSuccess,
            releaseOptions: choices.map(({ id, tag }) => ({
                value: id,
                label: tag,
            })),
            releaseId,
            modulePath: path ?? module?.path ?? '',
            moduleOptions: (releaseSource.data?.modulePaths ?? []).map(
                (value) => ({ value, label: value }),
            ),
            module,
            sourcePending,
            discoveryError: checked
                ? discoveryErrorKey(releases.error ?? source.error)
                : null,
            needsAssignment,
            canAssign,
            official,
            canSubmit,
        },
        setter: { setRepository, setOfficial },
        handler: {
            submitClaim,
            submitCandidate,
            handleCheckRepository,
            handleRepositoryChange,
            handleReleaseChange,
            handlePathChange,
            handleAssignmentChange,
        },
    }
}
