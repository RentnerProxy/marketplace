#!/usr/bin/env bash
set +x
set -euo pipefail

command=${1:?Expected bootstrap, refresh, maintain or publish}
case "$command" in
    bootstrap) [[ $# == 2 && -n "$2" ]] || exit 2 ;;
    refresh | maintain | publish) [[ $# == 1 ]] || exit 2 ;;
    *) exit 2 ;;
esac

{
    printf '%s\0' "${APP_CATALOG_SNAPSHOT_KEY:?}" "${APP_CATALOG_TIMESTAMP_KEY:?}"
    if [[ "$command" != refresh ]]; then
        printf '%s\0' "${APP_CATALOG_TARGETS_KEY:?}"
    fi
} | (
    unset APP_CATALOG_SNAPSHOT_KEY APP_CATALOG_TIMESTAMP_KEY APP_CATALOG_TARGETS_KEY
    exec bun --no-env-file .github/scripts/release/app-catalog/run.ts "$@"
)
