import { useRouter } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { AppError } from '@/lib/Errors/appError.ts'
import { toastAppError } from '@/shared/Errors/toastAppError.ts'
import { getRouteErrorDetails } from '@/lib/Errors/routeErrorDetails.ts'
import type {
    RouteErrorLogicReturn,
    UseRouteErrorLogicProps,
} from '@/shared/RouteErrorComponent/Types/routeError.types.ts'

function handleReload() {
    window.location.reload()
}

function reportRouteError(error: unknown) {
    toastAppError(
        import.meta.env.DEV
            ? error
            : new AppError('Die Anfrage konnte nicht verarbeitet werden.'),
    )
}

export default function useRouteErrorLogic({
    error,
    info,
}: UseRouteErrorLogicProps): RouteErrorLogicReturn {
    const router = useRouter()
    const [copied, setCopied] = useState(false)
    const [isTechnicalDetailsOpen, setIsTechnicalDetailsOpen] = useState(false)
    const [isRetrying, setIsRetrying] = useState(false)
    const details = useMemo(
        () => getRouteErrorDetails(error, info?.componentStack),
        [error, info?.componentStack],
    )

    useEffect(() => {
        reportRouteError(error)
    }, [error])

    async function handleRetry() {
        setIsRetrying(true)
        try {
            const activeMatchIds = new Set(
                router.state.matches.map(({ id }) => id),
            )
            // Router invalidation reruns loading and resets the match boundary.
            await router.invalidate({
                filter: ({ id }) => activeMatchIds.has(id),
            })
        } catch (retryError) {
            reportRouteError(retryError)
        } finally {
            setIsRetrying(false)
        }
    }

    async function handleCopyTechnicalDetails() {
        try {
            await navigator.clipboard.writeText(details.technicalDetails)
            setCopied(true)
            window.setTimeout(() => setCopied(false), 2000)
        } catch {
            setCopied(false)
        }
    }

    return {
        state: {
            copied,
            details,
            isTechnicalDetailsOpen,
            isRetrying,
        },
        handler: {
            handleCopyTechnicalDetails,
            handleReload,
            handleRetry,
        },
        setter: {
            setIsTechnicalDetailsOpen,
        },
    }
}
