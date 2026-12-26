import { createParamDecorator, ExecutionContext, SetMetadata, UnauthorizedException } from '@nestjs/common';
import type { Permission } from './permissions';
import type { AuthenticatedRequest, AuthenticatedUser, AuthRole } from './auth.types';

export const IS_PUBLIC_KEY = 'auth:is-public';
export const REQUIRED_ROLES_KEY = 'auth:required-roles';
export const PERMISSIONS_KEY = 'auth:required-permissions';

export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const Roles = (...roles: AuthRole[]) => SetMetadata(REQUIRED_ROLES_KEY, roles);

/** Declares the permissions a handler requires; enforced by PermissionsGuard. */
export const Permissions = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);

export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedUser => {
    const user = context.switchToHttp().getRequest<AuthenticatedRequest>().auth;
    if (!user) {
      throw new UnauthorizedException();
    }
    return user;
  },
);

export const CurrentTenantId = createParamDecorator((_data: unknown, context: ExecutionContext): string => {
  const tenantId = context.switchToHttp().getRequest<AuthenticatedRequest>().auth?.tenantId;
  if (!tenantId) {
    throw new UnauthorizedException();
  }
  return tenantId;
});
