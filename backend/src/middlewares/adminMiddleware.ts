import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './authMiddleware';
import { sendError } from '../utils/response';
import { logger } from '../utils/logger';

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const hasPrivilegedStaffRole =
    !req.staffRole || req.staffRole === 'super_admin' || req.staffRole === 'admin';

  if (!req.user || req.user.role !== 'admin' || !hasPrivilegedStaffRole) {
    logger.securityAlert('UNAUTHORIZED_ADMIN_ACCESS_ATTEMPT', {
      userId: req.user?.id,
      role: req.user?.role,
      staffRole: req.staffRole,
      ip: req.ip,
      path: req.originalUrl,
    });
    sendError(res, 'Access denied. Administrator privileges required.', 403, 'FORBIDDEN');
    return;
  }
  next();
}
