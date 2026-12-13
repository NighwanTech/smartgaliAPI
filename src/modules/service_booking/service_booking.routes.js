import express from 'express';
import * as serviceBookingController from './service_booking.controller.js';
import {
  authenticate,
  optionalAuthenticate,
  requireGlobalAdmin,
  requireProviderOrAdmin,
  requireAuthenticatedNonGuest,
} from '../../middleware/auth.middleware.js';
import { validateBody } from '../../middleware/validation.middleware.js';
import {
  createBookingSchema,
  cancelBookingSchema,
  rejectBookingSchema,
  scheduleBookingSchema,
  startBookingSchema,
  transitionBookingSchema,
  createRazorpayOrderSchema,
  verifyRazorpayPaymentSchema,
  payBookingSchema,
  refundBookingSchema,
} from './service_booking.validation.js';

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: ServiceBookings
 *   description: Enterprise Service Booking and Lifecycle State Machine APIs
 */

// ── Razorpay Payment Gateway routes ──────────────────────────────────────────
router.get('/razorpay/config', optionalAuthenticate, serviceBookingController.getRazorpayConfig);
router.post('/razorpay/create-order', optionalAuthenticate, validateBody(createRazorpayOrderSchema), serviceBookingController.createRazorpayOrder);
router.post('/razorpay/verify-payment', optionalAuthenticate, validateBody(verifyRazorpayPaymentSchema), serviceBookingController.verifyRazorpayPayment);
router.post('/razorpay/webhook', serviceBookingController.handleRazorpayWebhook);

// ── Resident Endpoints ────────────────────────────────────────────────────────

router.get('/available-slots/:listingId', serviceBookingController.getAvailableSlotsForListing);
router.post('/', authenticate, requireAuthenticatedNonGuest, validateBody(createBookingSchema), serviceBookingController.createBooking);
router.get('/my', authenticate, requireAuthenticatedNonGuest, serviceBookingController.getMyResidentBookings);

// ── Provider Endpoints ────────────────────────────────────────────────────────

router.get('/provider/requests', authenticate, requireProviderOrAdmin, serviceBookingController.getProviderRequests);
router.get('/provider/bookings', authenticate, requireProviderOrAdmin, serviceBookingController.getProviderBookings);

// ── Admin Monitoring ─────────────────────────────────────────────────────────

router.get('/admin/all', authenticate, requireGlobalAdmin, serviceBookingController.getAdminAllBookings);

// ── Booking Detail & Timeline ────────────────────────────────────────────────

router.get('/:id', authenticate, requireAuthenticatedNonGuest, serviceBookingController.getBookingById);
router.get('/:id/timeline', authenticate, requireAuthenticatedNonGuest, serviceBookingController.getBookingTimeline);

// ── Lifecycle State Machine Transitions ──────────────────────────────────────

router.post('/:id/accept', authenticate, requireAuthenticatedNonGuest, serviceBookingController.acceptBooking);
router.post('/:id/reject', authenticate, requireProviderOrAdmin, validateBody(rejectBookingSchema), serviceBookingController.rejectBooking);
router.post('/:id/schedule', authenticate, requireProviderOrAdmin, validateBody(scheduleBookingSchema), serviceBookingController.scheduleBooking);
router.post('/:id/reschedule', authenticate, requireAuthenticatedNonGuest, validateBody(scheduleBookingSchema), serviceBookingController.rescheduleBooking);
router.post('/:id/on-the-way', authenticate, requireProviderOrAdmin, serviceBookingController.onTheWayBooking);
router.post('/:id/start', authenticate, requireProviderOrAdmin, validateBody(startBookingSchema), serviceBookingController.startBooking);
router.post('/:id/complete', authenticate, requireProviderOrAdmin, serviceBookingController.completeBooking);
router.post('/:id/cancel', authenticate, requireAuthenticatedNonGuest, validateBody(cancelBookingSchema), serviceBookingController.cancelBooking);
router.put('/:id/transition', authenticate, requireAuthenticatedNonGuest, validateBody(transitionBookingSchema), serviceBookingController.transitionBooking);

// ── Payment & Refund Endpoints ───────────────────────────────────────────────
router.post('/:id/pay', authenticate, requireAuthenticatedNonGuest, validateBody(payBookingSchema), serviceBookingController.payBooking);
router.post('/:id/refund', authenticate, requireAuthenticatedNonGuest, validateBody(refundBookingSchema), serviceBookingController.refundBookingPayment);

router.delete('/:id', authenticate, requireGlobalAdmin, serviceBookingController.deleteBooking);

export default router;
