import { PERMISSIONS } from '@/config/permissions.config.ts'
import type { AccountType } from '@/lib/Auth/Types/account.types.ts'
import { hasPermission } from '@/lib/Permissions/permissions.ts'

export function canSubmitMarketplaceApps(
    account: { accountType: AccountType; emailVerifiedAt: Date | null },
    permissions: Array<string>,
) {
    return account.accountType === 'public'
        ? Boolean(account.emailVerifiedAt)
        : account.accountType === 'staff' &&
              hasPermission(permissions, PERMISSIONS.ADMIN_SUPER_USER)
}

export function canAssignMarketplaceNamespace(
    accountType: AccountType,
    permissions: Array<string>,
) {
    return (
        accountType === 'staff' &&
        hasPermission(permissions, PERMISSIONS.ADMIN_SUPER_USER) &&
        hasPermission(permissions, PERMISSIONS.ADMIN_MARKETPLACE_NAMESPACE)
    )
}
