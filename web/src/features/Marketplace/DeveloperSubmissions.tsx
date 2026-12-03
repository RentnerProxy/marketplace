import { TextInput } from '@rentnerkev/inputs'
import { CustomSelect } from '@rentnerkev/select'
import { FileCheck2, RefreshCw, Send } from 'lucide-react'
import { CANDIDATE_PIPELINE } from '@/config/submissions.config.ts'
import EditableStoreApps from '@/features/AppStore/Components/EditableStoreApps.tsx'
import useTranslationStore from '@/language/useTranslationStore.ts'
import { SubmissionQueue } from './Components/SubmissionQueue/index.tsx'
import SubmissionStep from './Components/SubmissionStep.tsx'
import { useDeveloperSubmissionsLogic } from './Hooks/useDeveloperSubmissionsLogic.ts'
import OfficialApps from './OfficialApps.tsx'
import type { DeveloperSubmissionsProps } from './Types/components.types.ts'

export default function DeveloperSubmissions({
    userId,
    canAssignOfficial = false,
    showOfficialProof = false,
}: DeveloperSubmissionsProps) {
    const { t } = useTranslationStore()
    const { state, setter, handler } = useDeveloperSubmissionsLogic(
        userId,
        canAssignOfficial,
    )
    const { module } = state

    return (
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
            <SubmissionStep
                step={1}
                title={t('submissions.steps.proofTitle')}
                description={t('submissions.steps.proofDescription')}
                isDone={state.proofVerified}
            >
                <form
                    onSubmit={handler.submitClaim}
                    className="flex flex-wrap items-end gap-3"
                >
                    <div className="min-w-48 flex-1">
                        <TextInput
                            label={t('submissions.repository')}
                            placeholder="https://github.com/owner/repository"
                            value={state.repository}
                            onValueChange={setter.setRepository}
                            maxLength={180}
                            disabled={state.editingDisabled}
                            required
                        />
                    </div>
                    <button
                        type="submit"
                        className="comic-btn comic-btn-sm comic-btn-white h-11"
                        disabled={state.editingDisabled}
                    >
                        <FileCheck2 aria-hidden="true" className="size-4" />
                        {t('submissions.requestProof')}
                    </button>
                </form>
                {state.claimsError && (
                    <p role="alert" className="mt-3 text-sm text-danger">
                        {t('submissions.loadError')}
                    </p>
                )}
                {state.buildsUnavailable && (
                    <p className="comic-notice mt-4 bg-background-dark p-3 text-sm text-secondary-text [--notice-tone:var(--color-warning)]">
                        {t('submissions.feedback.buildsUnavailable')}
                    </p>
                )}
                {state.repositoryOptions.length > 0 && (
                    <div className="mt-4 max-w-md">
                        <CustomSelect
                            label={t('submissions.selectRepository')}
                            value={state.claimId}
                            disabled={state.editingDisabled}
                            onValueChange={handler.handleRepositoryChange}
                            options={state.repositoryOptions}
                        />
                    </div>
                )}
                {state.selected && (
                    <div className="comic-notice mt-4 space-y-3 bg-background-dark p-4 text-sm">
                        <p>
                            {t('submissions.proofInstruction', {
                                path: state.selected.path,
                            })}
                        </p>
                        <code className="block wrap-anywhere font-mono text-primary-text">
                            {state.selected.challenge}
                        </code>
                        <p className="text-secondary-text">
                            {t('submissions.namespaceValue', {
                                namespace: state.selected.namespace,
                            })}
                        </p>
                        {showOfficialProof && state.selected.official && (
                            <p className="wrap-anywhere text-secondary-text">
                                {t('submissions.firstRelease.officialProof', {
                                    id: state.selected.id,
                                })}
                            </p>
                        )}
                        <button
                            type="button"
                            className="comic-btn comic-btn-sm comic-btn-white"
                            disabled={
                                state.editingDisabled || state.checkPending
                            }
                            onClick={handler.handleCheckRepository}
                        >
                            <RefreshCw aria-hidden="true" className="size-4" />
                            {t(
                                state.checked
                                    ? 'submissions.firstRelease.refresh'
                                    : 'submissions.firstRelease.check',
                            )}
                        </button>
                    </div>
                )}
            </SubmissionStep>

            <SubmissionStep
                step={2}
                title={t('submissions.steps.versionTitle')}
                description={t('submissions.steps.versionDescription')}
            >
                {!state.checked && (
                    <p className="text-sm text-secondary-text">
                        {t('submissions.steps.versionLocked')}
                    </p>
                )}
                {(state.releasesPending || state.sourcePending) && (
                    <p role="status" className="text-sm text-secondary-text">
                        {t('submissions.loading')}
                    </p>
                )}
                {state.discoveryError && (
                    <p role="alert" className="text-sm text-danger">
                        {t(state.discoveryError)}
                    </p>
                )}
                {state.proofVerified && state.releaseOptions.length === 0 && (
                    <p className="text-sm text-secondary-text">
                        {t('submissions.firstRelease.noReleases')}
                    </p>
                )}
                {state.releaseOptions.length > 0 && (
                    <form
                        onSubmit={handler.submitCandidate}
                        className="space-y-4"
                    >
                        <div className="grid gap-4 sm:grid-cols-2">
                            <CustomSelect
                                label={t('submissions.firstRelease.release')}
                                value={state.releaseId}
                                options={state.releaseOptions}
                                disabled={state.editingDisabled}
                                onValueChange={handler.handleReleaseChange}
                            />
                            {state.moduleOptions.length > 1 && (
                                <CustomSelect
                                    label={t('submissions.path')}
                                    value={state.modulePath}
                                    options={state.moduleOptions}
                                    disabled={state.editingDisabled}
                                    onValueChange={handler.handlePathChange}
                                />
                            )}
                        </div>
                        {module && (
                            <>
                                <dl className="grid gap-x-6 gap-y-3 rounded-xl border border-border-dark bg-(--marketplace-surface-subtle) p-4 text-sm sm:grid-cols-2 [&_dd]:wrap-anywhere [&_dt]:text-xs [&_dt]:font-medium [&_dt]:text-secondary-text">
                                    <div className="sm:col-span-2">
                                        <dt>{t('submissions.name')}</dt>
                                        <dd className="font-semibold">
                                            {module.display.name}
                                        </dd>
                                        <dd className="mt-1 text-secondary-text">
                                            {module.display.summary}
                                        </dd>
                                    </div>
                                    <div>
                                        <dt>{t('submissions.appId')}</dt>
                                        <dd>
                                            <code>{module.appId}</code>
                                        </dd>
                                    </div>
                                    <div>
                                        <dt>{t('submissions.version')}</dt>
                                        <dd>{module.version}</dd>
                                    </div>
                                    <div>
                                        <dt>
                                            {t('submissions.publisherName')}
                                        </dt>
                                        <dd>{module.publisherName}</dd>
                                    </div>
                                    <div>
                                        <dt>{t('submissions.license')}</dt>
                                        <dd>{module.display.license}</dd>
                                    </div>
                                    <div>
                                        <dt>{t('submissions.path')}</dt>
                                        <dd>
                                            <code>{module.path}</code>
                                        </dd>
                                    </div>
                                    <div>
                                        <dt>{t('submissions.targets')}</dt>
                                        <dd>
                                            {CANDIDATE_PIPELINE.targets.join(
                                                ' · ',
                                            )}
                                        </dd>
                                    </div>
                                </dl>
                                {module.isPublished ? (
                                    <div
                                        role="status"
                                        className="comic-notice space-y-1 bg-background-dark p-4 text-sm"
                                    >
                                        <p>
                                            {t(
                                                'submissions.feedback.initialReleasePublished',
                                            )}
                                        </p>
                                        <p>
                                            {t(
                                                'submissions.releaseNotifications.location',
                                            )}
                                        </p>
                                    </div>
                                ) : state.canAssign ? (
                                    <label className="flex items-start gap-2 text-sm">
                                        <input
                                            className="mt-0.5 size-4 accent-primary"
                                            type="checkbox"
                                            checked={state.official}
                                            disabled={state.editingDisabled}
                                            onChange={(event) =>
                                                setter.setOfficial(
                                                    event.target.checked,
                                                )
                                            }
                                        />
                                        {t(
                                            'submissions.firstRelease.assignOfficial',
                                        )}
                                    </label>
                                ) : (
                                    state.needsAssignment && (
                                        <p className="text-sm text-secondary-text">
                                            {t(
                                                'submissions.firstRelease.assignmentRequired',
                                            )}
                                        </p>
                                    )
                                )}
                                {!module.isPublished &&
                                    (!state.needsAssignment ||
                                        state.canAssign) && (
                                        <p className="text-sm text-secondary-text">
                                            {t(
                                                'submissions.firstRelease.workflowHint',
                                            )}
                                        </p>
                                    )}
                                <button
                                    type="submit"
                                    disabled={
                                        state.editingDisabled ||
                                        !state.canSubmit
                                    }
                                    className="comic-btn"
                                >
                                    <Send
                                        aria-hidden="true"
                                        className="size-4"
                                    />
                                    {t('submissions.submit')}
                                </button>
                            </>
                        )}
                    </form>
                )}
                {canAssignOfficial && module?.canManageOfficialAssignment && (
                    <OfficialApps
                        key={module.appId}
                        userId={userId}
                        appId={module.appId}
                        onAssignmentChange={handler.handleAssignmentChange}
                    />
                )}
            </SubmissionStep>

            <SubmissionStep
                step={3}
                title={t('submissions.steps.storeTitle')}
                description={t('submissions.steps.storeDescription')}
            >
                <EditableStoreApps />
            </SubmissionStep>

            <SubmissionQueue mode="developer" userId={userId} />
        </div>
    )
}
