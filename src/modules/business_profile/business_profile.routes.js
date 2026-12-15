import express from 'express';
import * as businessProfileController from './business_profile.controller.js';
import * as businessKycController from '../business_kyc/business_kyc.controller.js';
import { uploadImage } from '../../utils/fileUpload.js';
import { authenticate, optionalAuthenticate, requireGlobalAdmin, requireBusinessOwnerOrAdmin } from '../../middleware/auth.middleware.js';
import { requireBusinessOwnership } from '../../middleware/businessAuth.middleware.js';
import { requireSocietyRole } from '../../middleware/societyAuth.middleware.js';
import SocietyBusinessAccess from './society_business_access.model.js';
import { errorResponse } from '../../utils/response.js';

const router = express.Router();

const attachBusinessIdParam = (req, res, next) => {
  req.params.businessId = req.params.id;
  return requireBusinessOwnership(req, res, next);
};

const loadSocietyAccessContext = async (req, res, next) => {
  try {
    const access = await SocietyBusinessAccess.findOne({
      where: { id: req.params.accessId, is_deleted: false },
    });
    if (!access) {
      return errorResponse(res, 404, 'Society business access request not found.');
    }
    req.societyBusinessAccess = access;
    req.params.societyId = access.society_id;
    req.body = req.body || {};
    req.body.society_id = access.society_id;
    return requireSocietyRole(['admin'])(req, res, next);
  } catch (err) {
    return next(err);
  }
};

const businessMediaFields = uploadImage('business', 10 * 1024 * 1024).fields([
  { name: 'image', maxCount: 1 },
  { name: 'file', maxCount: 1 },
  { name: 'logo', maxCount: 1 },
  { name: 'banner', maxCount: 1 },
  { name: 'cover', maxCount: 1 },
]);

const extractBusinessMedia = (req, res, next) => {
  businessMediaFields(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.message || 'Invalid image file upload.',
      });
    }
    if (req.files) {
      req.file =
        req.files['image']?.[0] ||
        req.files['file']?.[0] ||
        req.files['logo']?.[0] ||
        req.files['banner']?.[0] ||
        req.files['cover']?.[0] ||
        null;
    }
    next();
  });
};

// Upload logo or cover banner media to persistent uploads/business storage (must precede '/:id')
router.post(
  '/upload-media',
  authenticate,
  requireBusinessOwnerOrAdmin,
  extractBusinessMedia,
  businessProfileController.uploadBusinessMedia
);

// Create & list profiles
router.post(
  '/',
  authenticate,
  requireBusinessOwnerOrAdmin,
  uploadImage('business').single('logo'),
  businessProfileController.createProfile
);
router.get('/', optionalAuthenticate, businessProfileController.getAllProfiles);

// Location-aware nearby discovery & coordinate pin resolution (must precede '/:id')
router.get('/resolve-pin', optionalAuthenticate, businessProfileController.resolvePinLocation);
router.get('/nearby', optionalAuthenticate, businessProfileController.getNearbyBusinesses);
router.get('/search-suggestions', optionalAuthenticate, businessProfileController.getSearchSuggestions);

// Current owner profile & settings
router.get('/me', authenticate, requireBusinessOwnerOrAdmin, businessProfileController.getMyProfile);
router.get('/me/settings', authenticate, requireBusinessOwnerOrAdmin, businessProfileController.getMySettings);
router.put('/me/settings', authenticate, requireBusinessOwnerOrAdmin, businessProfileController.updateMySettings);
router.patch('/me/settings', authenticate, requireBusinessOwnerOrAdmin, businessProfileController.updateMySettings);

// Resident Follow & Shop Updates routes (must precede '/:id')
router.get('/following/me', authenticate, businessProfileController.getFollowedBusinesses);
router.get('/following/updates', authenticate, businessProfileController.getFollowedBusinessUpdates);

// Society Admin business access moderation routes (must precede '/:id')
router.get(
  '/society-access/requests',
  authenticate,
  requireSocietyRole(['admin', 'committee']),
  businessProfileController.listSocietyBusinessRequests
);
router.post(
  '/society-access/:accessId/approve',
  authenticate,
  loadSocietyAccessContext,
  businessProfileController.approveSocietyAccess
);
router.post(
  '/society-access/:accessId/reject',
  authenticate,
  loadSocietyAccessContext,
  businessProfileController.rejectSocietyAccess
);
router.post(
  '/society-access/:accessId/suspend',
  authenticate,
  loadSocietyAccessContext,
  businessProfileController.suspendSocietyAccess
);
router.post(
  '/society-access/:accessId/revoke',
  authenticate,
  loadSocietyAccessContext,
  businessProfileController.revokeSocietyAccess
);

// Single business profile CRUD, settings, follow & coverage
router.get('/:id/settings', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessProfileController.getStoreSettings);
router.put('/:id/settings', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessProfileController.updateStoreSettings);
router.patch('/:id/settings', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessProfileController.updateStoreSettings);
router.get('/:id', optionalAuthenticate, businessProfileController.getProfileById);
router.post('/:id/follow', authenticate, businessProfileController.followBusiness);
router.delete('/:id/follow', authenticate, businessProfileController.unfollowBusiness);
router.put(
  '/:id',
  authenticate,
  requireBusinessOwnerOrAdmin,
  attachBusinessIdParam,
  uploadImage('business').single('logo'),
  businessProfileController.updateProfile
);
router.delete('/:id', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessProfileController.deleteProfile);

// Business location & coverage configuration routes
router.get('/:id/documents', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessKycController.getDocumentsForBusiness);
router.post('/:id/documents', authenticate, requireBusinessOwnerOrAdmin, attachBusinessIdParam, businessKycController.saveDocumentsForBusiness);
router.get('/:id/coverage', optionalAuthenticate, businessProfileController.getBusinessCoverage);
router.put(
  '/:id/coverage',
  authenticate,
  requireBusinessOwnerOrAdmin,
  attachBusinessIdParam,
  businessProfileController.updateBusinessCoverage
);
router.get(
  '/:id/society-access',
  optionalAuthenticate,
  businessProfileController.listBusinessSocietyAccess
);
router.post(
  '/:id/society-access',
  authenticate,
  requireBusinessOwnerOrAdmin,
  attachBusinessIdParam,
  businessProfileController.requestSocietyAccess
);

// Moderation & featured status actions (Global Admin only)
router.put('/:id/approve', authenticate, requireGlobalAdmin, businessProfileController.approveProfile);
router.put('/:id/reject', authenticate, requireGlobalAdmin, businessProfileController.rejectProfile);
router.put('/:id/feature', authenticate, requireGlobalAdmin, businessProfileController.featureProfile);
router.put('/:id/unfeature', authenticate, requireGlobalAdmin, businessProfileController.unfeatureProfile);

export default router;
