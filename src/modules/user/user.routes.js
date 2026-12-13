import express from 'express';
import * as userController from './user.controller.js';
import { uploadImage } from '../../utils/fileUpload.js';
import { authenticate, requireGlobalAdmin, requireSuperAdmin } from '../../middleware/auth.middleware.js';

const router = express.Router();
router.use(authenticate);

// Admin User Management (Super Admin Exclusive APIs)
router.get('/admin-users', requireSuperAdmin, userController.listAdminUsers);
router.post('/admin-users', requireSuperAdmin, userController.createAdminUser);
router.put('/admin-users/:id', requireSuperAdmin, userController.updateAdminUser);
router.put('/admin-users/:id/deactivate', requireSuperAdmin, userController.deactivateAdminUser);

// User CRUD, Directory & Moderation (Platform Administrator Exclusive)
router.get('/directory', requireGlobalAdmin, userController.getUsersDirectory);
router.get('/export', requireGlobalAdmin, userController.exportUsers);
router.get('/role-catalog', requireGlobalAdmin, userController.getRoleCatalog);
router.post('/', requireGlobalAdmin, uploadImage('user').single('profile_image'), userController.createUser);
router.get('/', requireGlobalAdmin, userController.getAllUsers);
router.get('/status/pending-verification', requireGlobalAdmin, userController.getPendingUsers);
router.get('/status/blocked', requireGlobalAdmin, userController.getBlockedUsersList);
router.get('/:id', requireGlobalAdmin, userController.getUserById);
router.put('/:id', requireGlobalAdmin, uploadImage('user').single('profile_image'), userController.updateUser);
router.put('/:id/app-role', requireGlobalAdmin, userController.updateUserAppRole);
router.delete('/:id', requireGlobalAdmin, userController.deleteUser);
router.put('/:id/block', requireGlobalAdmin, userController.blockUser);
router.put('/:id/unblock', requireGlobalAdmin, userController.unblockUser);
router.put('/:id/verify', requireGlobalAdmin, userController.verifyUser);
router.put('/:id/mute', requireGlobalAdmin, userController.muteUser);
router.put('/:id/unmute', requireGlobalAdmin, userController.unmuteUser);

// PBAC User Roles & User Direct Permissions (Super Admin Exclusive for system-level security administration)
router.get('/:id/roles', requireSuperAdmin, userController.getUserRoles);
router.put('/:id/roles', requireSuperAdmin, userController.updateUserRoles);
router.get('/:id/permissions', requireSuperAdmin, userController.getUserPermissions);
router.put('/:id/permissions', requireSuperAdmin, userController.updateUserPermissions);
router.delete('/:id/permissions/:permissionId', requireSuperAdmin, userController.deleteUserPermission);

export default router;
