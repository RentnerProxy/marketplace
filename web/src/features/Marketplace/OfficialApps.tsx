import { TextInput } from '@rentnerkev/inputs'
import useTranslationStore from '@/language/useTranslationStore.ts'
import { useOfficialAppsLogic } from './Hooks/useOfficialAppsLogic.ts'

export default function OfficialApps({
    userId,
    appId,
    onAssignmentChange,
}: {
    userId: string
    appId: string
    onAssignmentChange?: () => Promise<void>
}) {
    const { t } = useTranslationStore()
    const { state, setter, handler } = useOfficialAppsLogic(
        userId,
        appId,
        onAssignmentChange,
    )

    return (
        <section className="space-y-3 border-t border-border-dark pt-5">
            <h3 className="font-extrabold text-(color:--marketplace-ink-soft)">
                {t('submissions.firstRelease.officialAssignment')}
            </h3>
            {state.isPending && (
                <p role="status" className="text-sm text-secondary-text">
                    {t('submissions.loading')}
                </p>
            )}
            {state.isError && <p role="alert">{t('submissions.loadError')}</p>}
            {!state.isPending && !state.isError && !state.assignment && (
                <p className="text-sm text-secondary-text">
                    {t('submissions.noAssignment')}
                </p>
            )}
            {state.assignment && (
                <form onSubmit={handler.submit} className="space-y-3">
                    {state.assignment.claimId ? (
                        <p className="wrap-anywhere text-sm text-secondary-text">
                            {t('submissions.firstRelease.assignedProof', {
                                id: state.assignment.claimId,
                            })}
                        </p>
                    ) : (
                        <p className="text-sm text-secondary-text">
                            {t('submissions.noAssignment')}
                        </p>
                    )}
                    <TextInput
                        label={t('submissions.firstRelease.replacementProof')}
                        value={state.claimId}
                        onValueChange={setter.setClaimId}
                        maxLength={36}
                        disabled={state.pending}
                    />
                    <div className="flex flex-wrap gap-3">
                        <button
                            type="submit"
                            value="assign"
                            disabled={!state.canChange}
                            className="marketplace-table-control cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
                        >
                            {t('submissions.firstRelease.changeAssignment')}
                        </button>
                        <button
                            type="submit"
                            value="remove"
                            disabled={!state.canRemove}
                            className="marketplace-table-control cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
                        >
                            {t('submissions.removeAssignment')}
                        </button>
                    </div>
                </form>
            )}
        </section>
    )
}
