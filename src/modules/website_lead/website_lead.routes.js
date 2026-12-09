import express from 'express';
import { authenticate, optionalAuthenticate, requireGlobalAdmin } from '../../middleware/auth.middleware.js';
import { makeRateLimiter } from '../../middleware/rateLimit.middleware.js';
import * as controller from './website_lead.controller.js';

const router = express.Router();

const websiteLeadSubmitLimiter = makeRateLimiter({
  name: 'website_lead_submit',
  prefix: 'website_lead_submit',
  windowMs: 60 * 1000,
  max: 20,
  message: 'Too many demo requests submitted. Please try again in a minute.',
  identityFields: ['email', 'phone'],
});

// Public Website Demo / Contact submission
router.post('/', optionalAuthenticate, websiteLeadSubmitLimiter, controller.createPublicLead);

// Admin Panel CRUD Routes (Super Admin / Global Admin)
router.get('/', authenticate, requireGlobalAdmin, controller.listLeads);
router.post('/admin', authenticate, requireGlobalAdmin, controller.createAdminLead);
router.get('/:id', authenticate, requireGlobalAdmin, controller.getLeadById);
router.patch('/:id/status', authenticate, requireGlobalAdmin, controller.updateLeadStatus);
router.put('/:id/status', authenticate, requireGlobalAdmin, controller.updateLeadStatus);
router.patch('/:id', authenticate, requireGlobalAdmin, controller.updateLead);
router.put('/:id', authenticate, requireGlobalAdmin, controller.updateLead);
router.delete('/:id', authenticate, requireGlobalAdmin, controller.deleteLead);

export default router;
