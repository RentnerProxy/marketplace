import { useRef, useState, type SubmitEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CANDIDATE_PIPELINE } from '@/config/submissions.config.ts'
import {
    createSubmissionHandler,
    getRepositoryClaimsHandler,
    requestRepositoryClaimHandler,
} from '../middleware.ts'
import { claimInput, submitInput } from '../validation.ts'
import { APP_STORE_QUERY_KEY } from '@/lib/AppStore/appStoreQueries.ts'
import { useSubmissionFeedback } from './useSubmissionFeedback.ts'

const initialFields = {
    commit: '',
    path: '.',
    appId: '',
    version: '',
    publisherName: '',
    name: '',
    summary: '',
    license: '',
    configSchema: '',
}
const candidateFields = [
    // Validate the full SHA after trimming pasted whitespace.
    { name: 'commit', maxLength: undefined },
    { name: 'path', maxLength: 200 },
    { name: 'appId', maxLength: 97 },
    { name: 'version', maxLength: 64 },
    { name: 'publisherName', maxLength: 80 },
    { name: 'name', maxLength: 80 },
    { name: 'summary', maxLength: 400 },
    { name: 'license', maxLength: 64 },
    { name: 'configSchema', maxLength: 240 },
] as const satisfies ReadonlyArray<{
    name: CandidateField
    maxLength: number | undefined
}>

type CandidateField = keyof typeof initialFields

/** The form fields behind the parts of the request that failed validation, in form order. */
function invalidFieldsOf(issues: ReadonlyArray<{ path: PropertyKey[] }>) {
    const names = new Set(
        issues.map(({ path: [first, second] }) =>
            first === 'display' ? second : first,
        ),
    )
    return candidateFields
        .map(({ name }) => name)
        .filter((name) => names.has(name))
}

/**
 * The submission the form describes. A copied value often brings a space, tab or line break at its
 * ends; the form drops them, so only the value itself is checked against the manifest formats.
 */
function candidateRequest(fields: typeof initialFields, claimId: string) {
    const clean = (name: CandidateField) => fields[name].trim()
    return {
        claimId,
        commit: clean('commit').toLowerCase(),
        path: clean('path'),
        appId: clean('appId'),
        version: clean('version'),
        publisherName: clean('publisherName'),
        display: {
            name: clean('name'),
            summary: clean('summary'),
            license: clean('license'),
        },
        configSchema: clean('configSchema') || undefined,
        targets: [...CANDIDATE_PIPELINE.targets],
    }
}

export function useDeveloperSubmissionsLogic(userId: string) {
    const client = useQueryClient()
    const [repository, setRepository] = useState('')
    const [selectedClaimId, setClaimId] = useState('')
    const [fields, setFields] = useState(initialFields)
    const [invalidFields, setInvalidFields] = useState<
        ReadonlyArray<CandidateField>
    >([])
    const attempt = useRef<{ fingerprint: string; id: string }>(null)
    const feedback = useSubmissionFeedback()
    const claims = useQuery({
        queryKey: ['marketplace-claims', userId],
        queryFn: ({ signal }) => getRepositoryClaimsHandler({ signal }),
    })
    const selected =
        claims.data?.claims.find((claim) => claim.id === selectedClaimId) ??
        claims.data?.claims[0]
    const claimId = selected?.id ?? ''

    const claimMutation = useMutation({
        mutationFn: async () => {
            const parsed = claimInput.safeParse({
                repository: repository.trim(),
            })
            if (!parsed.success) throw new Error('invalidInput')
            return requestRepositoryClaimHandler({ data: parsed.data })
        },
        onSuccess: async (claim) => {
            setClaimId(claim.id)
            setRepository('')
            await client.invalidateQueries({
                queryKey: ['marketplace-claims', userId],
            })
            feedback.success('claim')
        },
        onError: feedback.error,
    })

    const submissionMutation = useMutation({
        mutationFn: async () => {
            const request = candidateRequest(fields, claimId)
            const fingerprint = JSON.stringify(request)
            if (attempt.current?.fingerprint !== fingerprint) {
                attempt.current = { fingerprint, id: crypto.randomUUID() }
            }
            const parsed = submitInput.safeParse({
                ...request,
                requestId: attempt.current.id,
            })
            if (!parsed.success) {
                setInvalidFields(invalidFieldsOf(parsed.error.issues))
                throw new Error('invalidInput')
            }
            setInvalidFields([])
            return createSubmissionHandler({ data: parsed.data })
        },
        onSuccess: async () => {
            setFields(initialFields)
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

    function submitClaim(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (!claimMutation.isPending) claimMutation.mutate()
    }

    function submitCandidate(event: SubmitEvent<HTMLFormElement>) {
        event.preventDefault()
        if (selected && !submissionMutation.isPending)
            submissionMutation.mutate()
    }

    return {
        state: {
            repository,
            claims,
            claimId,
            selected,
            fields: candidateFields.map(({ name, maxLength }) => ({
                name,
                maxLength,
                value: fields[name],
                required: name !== 'configSchema',
                invalid: invalidFields.includes(name),
            })),
            claimPending: claimMutation.isPending,
            submitPending: submissionMutation.isPending,
        },
        setter: {
            setRepository,
            setClaimId,
            setField: (name: CandidateField, value: string) => {
                setFields((current) => ({ ...current, [name]: value }))
                setInvalidFields((current) =>
                    current.filter((entry) => entry !== name),
                )
            },
        },
        handler: { submitClaim, submitCandidate },
    }
}
