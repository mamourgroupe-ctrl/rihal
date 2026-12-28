import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from './auth.decorators';
import type { AuthenticatedRequest } from './auth.types';
import { hasPermission, type Permission } from './permissions';

/**
 * Enforces @Permissions(...) metadata after JwtAuthGuard and RolesGuard.
 * Routes without permission metadata keep today's behavior (any
 * authenticated tenant user), so registering this guard changes nothing
 * for existing routes; new financial/document routes must declare
 * permissions explicitly.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<Permission[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredPermissions?.length) {
      return true;
    }

    const user = context.switchToHttp().getRequest<AuthenticatedRequest>().auth;
    if (!user) {
      throw new ForbiddenException('Insufficient permission');
    }
    const granted = requiredPermissions.every((permission) => hasPermission(user.role, permission));
    if (!granted) {
      throw new ForbiddenException('Insufficient permission');
    }
    return true;
  }
}
