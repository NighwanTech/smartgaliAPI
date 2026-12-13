import * as userService from './user.service.js';
import * as permissionService from '../permission/permission.service.js';
import { successResponse, errorResponse } from '../../utils/response.js';

const escapeCsvField = (value) => {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const handleServiceError = (res, error, next) => {
  if (error?.statusCode) {
    return errorResponse(res, error.statusCode, error.message);
  }
  if (error?.message?.includes('Forbidden')) {
    return errorResponse(res, 403, error.message);
  }
  return next(error);
};

export const createUser = async (req, res, next) => {
  try {
    const user = await userService.createUser(req.body, req.user);
    return successResponse(res, 201, 'User created successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const getAllUsers = async (req, res, next) => {
  try {
    const users = await userService.getAllUsers(req.query);
    return successResponse(res, 200, 'Users fetched successfully', users);
  } catch (error) {
    return next(error);
  }
};

export const getUsersDirectory = async (req, res, next) => {
  try {
    const directory = await userService.getUsersDirectory(req.query);
    return successResponse(res, 200, 'Users directory fetched successfully', directory);
  } catch (error) {
    return next(error);
  }
};

export const getRoleCatalog = async (req, res, next) => {
  try {
    const catalog = await userService.getRoleCatalog(req.user);
    return successResponse(res, 200, 'Role catalog fetched successfully', catalog);
  } catch (error) {
    return next(error);
  }
};

export const exportUsers = async (req, res, next) => {
  try {
    const data = await userService.exportUsersDirectory(req.query);
    if (String(req.query.format || '').toLowerCase() === 'csv') {
      const headers = [
        'User ID',
        'Username',
        'Full Name',
        'Email',
        'Phone',
        'App Role',
        'Normalized Role',
        'Role Label',
        'PBAC Roles',
        'Status',
        'Active',
        'Verified',
        'Profile Complete',
        'Location',
        'Provider Profile',
        'Business Profile',
        'Last Login',
        'Created At',
      ];
      const rows = data.items.map((u) => [
        u.userId,
        u.userName || '',
        u.fullName || '',
        u.email || '',
        u.phone || '',
        u.userRole || '',
        u.normalizedRole || '',
        u.roleLabel || '',
        (u.pbacRoles || []).map((r) => r.role_code || r.roleName).join(' | '),
        u.status || '',
        u.is_active ? 'Yes' : 'No',
        u.is_verified ? 'Yes' : 'No',
        u.isProfileComplete ? 'Yes' : 'No',
        u.locationName || '',
        u.providerProfile ? `#${u.providerProfile.id} (${u.providerProfile.verification_status})` : '',
        u.businessProfile ? `#${u.businessProfile.id} (${u.businessProfile.verification_status})` : '',
        u.last_login || '',
        u.created_at || '',
      ]);
      const csvLines = [headers, ...rows].map((row) => row.map(escapeCsvField).join(',')).join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="smartgali-users-${Date.now()}.csv"`);
      return res.status(200).send(`\uFEFF${csvLines}`);
    }
    return successResponse(res, 200, 'Users export generated successfully', data);
  } catch (error) {
    return next(error);
  }
};

export const getUserById = async (req, res, next) => {
  try {
    const user = await userService.getUserById(req.params.id);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User fetched successfully', user);
  } catch (error) {
    return next(error);
  }
};

export const updateUser = async (req, res, next) => {
  try {
    const user = await userService.updateUser(req.params.id, req.body, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User updated successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const updateUserAppRole = async (req, res, next) => {
  try {
    const result = await userService.changeUserAppRole(req.params.id, req.body, req.user);
    if (!result) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User role updated successfully', result);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const deleteUser = async (req, res, next) => {
  try {
    const user = await userService.softDeleteUser(
      req.params.id,
      req.body?.deletedRemarks,
      req.user?.id,
      req.user,
    );
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User deleted successfully');
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const blockUser = async (req, res, next) => {
  try {
    const user = await userService.blockUser(req.params.id, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User blocked successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const unblockUser = async (req, res, next) => {
  try {
    const user = await userService.unblockUser(req.params.id, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User unblocked successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const verifyUser = async (req, res, next) => {
  try {
    const user = await userService.verifyUser(req.params.id, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User verified successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const muteUser = async (req, res, next) => {
  try {
    const user = await userService.updateUser(req.params.id, { is_muted: true }, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User muted successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const unmuteUser = async (req, res, next) => {
  try {
    const user = await userService.updateUser(req.params.id, { is_muted: false }, req.user);
    if (!user) return errorResponse(res, 404, 'User not found');
    return successResponse(res, 200, 'User unmuted successfully', user);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const getPendingUsers = async (req, res, next) => {
  try {
    const users = await userService.getPendingVerifications();
    return successResponse(res, 200, 'Pending users fetched successfully', users);
  } catch (error) {
    return next(error);
  }
};

export const getBlockedUsersList = async (req, res, next) => {
  try {
    const users = await userService.getBlockedUsers();
    return successResponse(res, 200, 'Blocked users fetched successfully', users);
  } catch (error) {
    return next(error);
  }
};

// PBAC User Role & Direct Permission Controllers
export const getUserRoles = async (req, res, next) => {
  try {
    const roles = await permissionService.getUserRoles(req.params.id);
    return successResponse(res, 200, 'User roles fetched successfully', roles);
  } catch (error) {
    return next(error);
  }
};

export const updateUserRoles = async (req, res, next) => {
  try {
    const roleIds = req.body.roleIds || req.body.roles || [];
    const roles = await permissionService.assignRolesToUser(req.params.id, roleIds, req.user);
    return successResponse(res, 200, 'User roles updated successfully', roles);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const getUserPermissions = async (req, res, next) => {
  try {
    const permissions = await permissionService.getUserDirectPermissions(req.params.id);
    return successResponse(res, 200, 'User direct permissions fetched successfully', permissions);
  } catch (error) {
    return next(error);
  }
};

export const updateUserPermissions = async (req, res, next) => {
  try {
    const assignments = req.body.permissions || req.body.assignments || [];
    const permissions = await permissionService.assignDirectUserPermissions(req.params.id, assignments, req.user);
    return successResponse(res, 200, 'User direct permissions updated successfully', permissions);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const deleteUserPermission = async (req, res, next) => {
  try {
    await permissionService.removeDirectUserPermission(req.params.id, req.params.permissionId, req.user);
    return successResponse(res, 200, 'User direct permission removed successfully');
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

// Admin User Management Controllers (Super Admin Exclusive)
export const listAdminUsers = async (req, res, next) => {
  try {
    const admins = await userService.listAdminUsers();
    return successResponse(res, 200, 'Admin users fetched successfully', admins);
  } catch (error) {
    return next(error);
  }
};

export const createAdminUser = async (req, res, next) => {
  try {
    const admin = await userService.createAdminUser(req.body, req.user);
    return successResponse(res, 201, 'Admin user created successfully', admin);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const updateAdminUser = async (req, res, next) => {
  try {
    const admin = await userService.updateAdminUser(req.params.id, req.body, req.user);
    if (!admin) return errorResponse(res, 404, 'Admin user not found');
    return successResponse(res, 200, 'Admin user updated successfully', admin);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};

export const deactivateAdminUser = async (req, res, next) => {
  try {
    const admin = await userService.deactivateAdminUser(req.params.id, req.user);
    if (!admin) return errorResponse(res, 404, 'Admin user not found');
    return successResponse(res, 200, 'Admin user deactivated successfully', admin);
  } catch (error) {
    return handleServiceError(res, error, next);
  }
};
