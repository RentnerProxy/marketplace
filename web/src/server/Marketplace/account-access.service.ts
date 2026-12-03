import { and, eq } from 'drizzle-orm'
import { PERMISSIONS } from '@/config/permissions.config.ts'
import { db } from '@/db'
import { users } from '@/db/schema.ts'
import type {
    DatabaseReader,
    DatabaseTransaction,
} from '@/lib/Database/Types/database.types.ts'
import { hasPermission } from '@/lib/Permissions/permissions.ts'
import { getUserPermissionKeys } from '@/lib/Permissions/userPermissions.ts'
import {
    AuthenticationRequiredError,
    PermissionDeniedError,
} from '@/server/Auth/authorization.errors.ts'
import { requireAuthenticatedFeatureAccessService } from '@/server/Auth/authorization.service.ts'

type MarketplaceAction = 'submit' | 'rate' | 'review' | 'assignNamespace'

function canSubmit(
    account: Pick<typeof users.$inferSelect, 'accountType' | 'emailVerifiedAt'>,
    permissionKeys: Array<string>,
) {
    return account.accountType === 'public'
        ? Boolean(account.emailVerifiedAt)
        : hasPermission(permissionKeys, PERMISSIONS.ADMIN_SUPER_USER)
}

function canAssignNamespace(permissionKeys: Array<string>) {
    return (
        hasPermission(permissionKeys, PERMISSIONS.ADMIN_SUPER_USER) &&
        hasPermission(permissionKeys, PERMISSIONS.ADMIN_MARKETPLACE_NAMESPACE)
    )
}

export async function requireMarketplaceAccountAccessService(
    action: MarketplaceAction,
) {
    const { sessionUser, permissionKeys } =
        await requireAuthenticatedFeatureAccessService()
    if (sessionUser.expiresAt.getTime() <= Date.now())
        throw new AuthenticationRequiredError()

    const allowed =
        action === 'submit'
            ? canSubmit(sessionUser, permissionKeys)
            : action === 'rate'
              ? sessionUser.accountType === 'public' &&
                sessionUser.emailVerifiedAt
              : sessionUser.accountType === 'staff' &&
                (action === 'assignNamespace'
                    ? canAssignNamespace(permissionKeys)
                    : hasPermission(
                          permissionKeys,
                          PERMISSIONS.ADMIN_MARKETPLACE_REVIEW,
                      ))
    if (!allowed) throw new PermissionDeniedError()

    return { userId: sessionUser.id }
}

export async function requireMarketplaceSubmissionMutationService(
    tx: DatabaseTransaction,
    userId: string,
) {
    // Audited submission writes hold the actor lock while checking current access.
    const account = await readActiveMarketplaceAccount(tx, userId)
    if (!account) throw new PermissionDeniedError()

    const permissions =
        account.accountType === 'staff'
            ? await getUserPermissionKeys(userId, tx)
            : []
    if (!canSubmit(account, permissions)) throw new PermissionDeniedError()
}

export async function canAssignOfficialAppService(
    userId: string,
    reader: DatabaseReader = db,
) {
    const account = await readActiveMarketplaceAccount(reader, userId)
    return (
        account?.accountType === 'staff' &&
        canAssignNamespace(await getUserPermissionKeys(userId, reader))
    )
}

async function readActiveMarketplaceAccount(
    reader: DatabaseReader,
    userId: string,
) {
    const [account] = await reader
        .select({
            accountType: users.accountType,
            emailVerifiedAt: users.emailVerifiedAt,
        })
        .from(users)
        .where(
            and(
                eq(users.id, userId),
                eq(users.isActive, true),
                eq(users.isDeleted, false),
            ),
        )
    return account
}
