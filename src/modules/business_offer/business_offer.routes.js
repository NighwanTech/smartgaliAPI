import express from 'express';
import * as businessOfferController from './business_offer.controller.js';
import {
  authenticate,
  optionalAuthenticate,
  requireBusinessOwnerOrAdmin,
} from '../../middleware/auth.middleware.js';
import { requireBusinessOwnership } from '../../middleware/businessAuth.middleware.js';

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: BusinessOffers
 *   description: Enterprise Bulk Offer Campaigns, Discount Groups & Scopes APIs
 */

// Public storefront offer discovery (Residents & guests)
router.get('/', optionalAuthenticate, businessOfferController.getAllOffers);
router.get('/business/:businessId', optionalAuthenticate, businessOfferController.getOffersByBusiness);
router.get('/:id', optionalAuthenticate, businessOfferController.getOfferById);

// Business Owner merchant campaign management
router.post('/', authenticate, requireBusinessOwnerOrAdmin, requireBusinessOwnership, businessOfferController.createOffer);
router.post('/preview', authenticate, requireBusinessOwnerOrAdmin, requireBusinessOwnership, businessOfferController.previewOfferCampaign);
router.get('/business/:businessId/eligible-catalog', authenticate, requireBusinessOwnerOrAdmin, requireBusinessOwnership, businessOfferController.getEligibleCatalogForOffers);
router.put('/:id', authenticate, requireBusinessOwnerOrAdmin, businessOfferController.updateOffer);
router.patch('/:id/toggle', authenticate, requireBusinessOwnerOrAdmin, businessOfferController.toggleOfferStatus);
router.delete('/:id', authenticate, requireBusinessOwnerOrAdmin, businessOfferController.deleteOffer);

export default router;
