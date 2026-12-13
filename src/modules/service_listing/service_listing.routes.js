import express from 'express';
import { uploadImage } from '../../utils/fileUpload.js';
import * as serviceListingController from './service_listing.controller.js';
import { authenticate, optionalAuthenticate, requireGlobalAdmin, requireProviderOrAdmin } from '../../middleware/auth.middleware.js';
import { validateBody, validateQuery } from '../../middleware/validation.middleware.js';
import { errorResponse } from '../../utils/response.js';
import env from '../../config/env.js';
import {
  createListingSchema,
  updateListingSchema,
  moderateListingSchema,
  queryListingsSchema,
  coverageAreaItemSchema,
  slotConfigSchema,
  dateSlotOverrideActionSchema,
} from './service_listing.validation.js';

const router = express.Router();

/**
 * Middleware: Authenticates JWT token cleanly (explicit BYPASS_SERVICE_AUTH=true opt-in only for local dev).
 */
export const authenticateOrDevBypass = async (req, res, next) => {
  const isDevBypass =
    process.env.NODE_ENV === 'development' &&
    process.env.BYPASS_SERVICE_AUTH === 'true';
  const authHeader = req.headers.authorization;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authenticate(req, res, (err) => {
      if (err) {
        if (isDevBypass) {
          req.user = { id: 391, userId: 391, userRole: 'provider' };
          return next();
        }
        return next(err);
      }
      return next();
    });
  }

  if (isDevBypass) {
    req.user = { id: 391, userId: 391, userRole: 'provider' };
    return next();
  }

  return errorResponse(res, 401, 'Access denied. No token provided.');
};

/**
 * @swagger
 * tags:
 *   name: ServiceListings
 *   description: Enterprise Service Listing and Marketplace APIs
 */

// ── Provider Own Listings ────────────────────────────────────────────────────

router.get('/my/listings', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.getMyListings);

// ── Admin Moderation ─────────────────────────────────────────────────────────

router.get('/admin/all', authenticate, requireGlobalAdmin, serviceListingController.getAdminAllListings);
router.patch('/:id/toggle-status', authenticate, requireGlobalAdmin, serviceListingController.toggleListingStatus);
router.patch('/:id/moderate', authenticate, requireGlobalAdmin, validateBody(moderateListingSchema), serviceListingController.moderateListing);
router.post('/bulk-delete', authenticate, requireGlobalAdmin, serviceListingController.bulkDeleteListings);

// ── Public / Discovery Routes (Guest & Resident) ─────────────────────────────

router.get('/', optionalAuthenticate, validateQuery(queryListingsSchema), serviceListingController.getAllListings);
router.get('/:id', optionalAuthenticate, serviceListingController.getListingById);
router.post('/:id/calculate-price', optionalAuthenticate, serviceListingController.calculatePrice);
router.all('/:id/check-coverage', optionalAuthenticate, serviceListingController.checkCoverage);
router.get('/:id/coverage', optionalAuthenticate, serviceListingController.getListingCoverage);
router.post('/:id/coverage', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(coverageAreaItemSchema), serviceListingController.addListingCoverage);
router.put('/:id/coverage/:areaId', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(coverageAreaItemSchema), serviceListingController.updateListingCoverage);
router.delete('/:id/coverage/:areaId', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.deleteListingCoverage);
router.post('/:id/favorite', optionalAuthenticate, serviceListingController.toggleFavorite);

// ── Step 5: Enterprise Media & KYC Routes ────────────────────────────────────

router.get('/:id/media', optionalAuthenticate, serviceListingController.getListingMedia);
router.post(
  '/:id/media',
  authenticateOrDevBypass,
  requireProviderOrAdmin,
  uploadImage('services').fields([
    { name: 'photo', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  serviceListingController.uploadListingMedia
);
router.delete('/:id/media/:mediaId', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.deleteListingMedia);
router.get('/:id/kyc-status', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.getListingKycStatus);
router.post('/:id/submit', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.submitListingForReview);


// ── Provider Listing CRUD ────────────────────────────────────────────────────

router.post('/', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(createListingSchema), serviceListingController.createListing);
router.get('/:id/slot-inventory', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.getListingSlotInventory);
router.put('/:id/slot-config', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(slotConfigSchema), serviceListingController.updateListingSlotConfig);
router.patch('/:id/slots/date-override', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(dateSlotOverrideActionSchema), serviceListingController.updateListingDateSlotOverride);
router.put('/:id', authenticateOrDevBypass, requireProviderOrAdmin, validateBody(updateListingSchema), serviceListingController.updateListing);
router.patch('/:id/pause', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.pauseListing);
router.patch('/:id/resume', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.resumeListing);
router.delete('/:id', authenticateOrDevBypass, requireProviderOrAdmin, serviceListingController.deleteListing);

export default router;
