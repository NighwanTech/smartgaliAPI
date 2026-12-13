import { sanitizeBookingForParty } from './booking_privacy.utils.js';
import { successResponse, errorResponse } from '../../utils/response.js';
import * as serviceBookingService from './service_booking.service.js';
import * as razorpayService from './razorpay.service.js';
import { isGlobalAdminUser } from '../../middleware/auth.middleware.js';

export const createBooking = async (req, res, next) => {
  try {
    const booking = await serviceBookingService.createBooking(req.body, req.user);
    return successResponse(res, 201, 'Service booking created successfully', booking);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

export const getMyResidentBookings = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.user?.userId;
    const bookings = await serviceBookingService.getMyResidentBookings(userId, req.query.status);
    return successResponse(res, 200, 'Resident bookings fetched successfully', bookings);
  } catch (error) {
    next(error);
  }
};

export const getProviderRequests = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.user?.userId;
    const requests = await serviceBookingService.getProviderBookings(userId, { isRequestsOnly: true });
    const sanitized = requests
      .map((item) => sanitizeBookingForParty(item, req.user))
      .filter(Boolean);
    return successResponse(res, 200, 'Provider booking requests fetched successfully', sanitized);
  } catch (error) {
    next(error);
  }
};

export const getProviderBookings = async (req, res, next) => {
  try {
    const userId = req.user?.id || req.user?.userId;
    const bookings = await serviceBookingService.getProviderBookings(userId, { statusFilter: req.query.status });
    const sanitized = bookings
      .map((item) => sanitizeBookingForParty(item, req.user))
      .filter(Boolean);
    return successResponse(res, 200, 'Provider bookings fetched successfully', sanitized);
  } catch (error) {
    next(error);
  }
};

export const getAdminAllBookings = async (req, res, next) => {
  try {
    const result = await serviceBookingService.getAdminAllBookings(req.query);
    return successResponse(res, 200, 'Admin bookings fetched successfully', result);
  } catch (error) {
    next(error);
  }
};

export const getBookingById = async (req, res, next) => {
  try {
    const booking = await serviceBookingService.getBookingById(req.params.id);
    if (!booking) {
      return errorResponse(res, 404, 'Service booking not found');
    }

    const userId = req.user?.id || req.user?.userId;
    const isAdmin = isGlobalAdminUser(req.user);
    const isResident = booking.user_id === userId;
    const isProvider = booking.provider?.user_id === userId || booking.listing?.provider?.user_id === userId;

    if (!isAdmin && !isResident && !isProvider) {
      return errorResponse(res, 403, 'Forbidden: You do not have permission to view this booking');
    }

    // Convert to JSON and apply Doorstep PIN privacy rule:
    // Only resident or admin can view the plaintext PIN before it is verified!
    const bookingJson = booking.toJSON ? booking.toJSON() : { ...booking };
    if (isProvider && !isAdmin && !bookingJson.doorstep_pin_verified) {
      bookingJson.doorstep_pin = null; // Do NOT leak doorstep PIN to provider before arrival verification!
    }

    return successResponse(res, 200, 'Service booking fetched successfully', bookingJson);
  } catch (error) {
    next(error);
  }
};

export const getBookingTimeline = async (req, res, next) => {
  try {
    const booking = await serviceBookingService.getBookingById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');

    const userId = req.user?.id || req.user?.userId;
    const isAdmin = isGlobalAdminUser(req.user);
    const isResident = booking.user_id === userId;
    const isProvider = booking.provider?.user_id === userId || booking.listing?.provider?.user_id === userId;

    if (!isAdmin && !isResident && !isProvider) {
      return errorResponse(res, 403, 'Forbidden');
    }

    const timelines = await serviceBookingService.getBookingTimelines(req.params.id);
    return successResponse(res, 200, 'Booking timeline fetched successfully', timelines);
  } catch (error) {
    next(error);
  }
};

// Transition Endpoints
export const acceptBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'accept', req.body, req.user);
    return successResponse(res, 200, 'Booking accepted successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const rejectBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'reject', req.body, req.user);
    return successResponse(res, 200, 'Booking rejected successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const rescheduleBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'schedule', req.body, req.user);
    return successResponse(res, 200, 'Booking rescheduled successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const scheduleBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'schedule', req.body, req.user);
    return successResponse(res, 200, 'Booking scheduled successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const onTheWayBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'on_the_way', req.body, req.user);
    return successResponse(res, 200, 'Booking status updated to On The Way', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const startBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'start', req.body, req.user);
    return successResponse(res, 200, 'Doorstep PIN verified. Service started.', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const completeBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'complete', req.body, req.user);
    return successResponse(res, 200, 'Service completed successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const cancelBooking = async (req, res, next) => {
  try {
    const updated = await serviceBookingService.transitionBooking(req.params.id, 'cancel', req.body, req.user);
    return successResponse(res, 200, 'Booking cancelled successfully', updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const transitionBooking = async (req, res, next) => {
  try {
    const { action, ...params } = req.body;
    const updated = await serviceBookingService.transitionBooking(req.params.id, action, params, req.user);
    return successResponse(res, 200, `Booking transitioned to ${updated.status} successfully`, updated);
  } catch (error) {
    if (error.statusCode) return errorResponse(res, error.statusCode, error.message);
    next(error);
  }
};

export const deleteBooking = async (req, res, next) => {
  try {
    const { deletedRemarks } = req.body;
    const updated_by = req.user?.id || req.user?.userId;
    const booking = await serviceBookingService.softDeleteBooking(req.params.id, deletedRemarks, updated_by);
    if (!booking) {
      return errorResponse(res, 404, 'Service booking not found');
    }
    return successResponse(res, 200, 'Service booking deleted successfully', null);
  } catch (error) {
    next(error);
  }
};


export const getAvailableSlotsForListing = async (req, res, next) => {
  try {
    const { listingId } = req.params;
    const { date } = req.query;
    const targetDate = date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const data = await serviceBookingService.getAvailableSlots(listingId, targetDate);
    return successResponse(res, 200, 'Available slots fetched successfully', data);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

// ── Razorpay Payment Gateway Controller Methods ─────────────────────────────

export const getRazorpayConfig = async (req, res) => {
  try {
    const keyId = razorpayService.getRazorpayKeyId();
    return successResponse(res, 200, 'Razorpay configuration retrieved.', { key_id: keyId });
  } catch (err) {
    return errorResponse(res, 500, 'Failed to fetch Razorpay config.');
  }
};

export const createRazorpayOrder = async (req, res) => {
  try {
    const rzpOrder = await serviceBookingService.createRazorpayOrderForService(req.body, req.user);
    return successResponse(res, 200, 'Razorpay order created successfully.', rzpOrder);
  } catch (err) {
    return errorResponse(res, err.statusCode || 400, err.message || 'Failed to create Razorpay order.');
  }
};

export const verifyRazorpayPayment = async (req, res) => {
  try {
    const { booking_id, razorpay_order_id, razorpay_payment_id, razorpay_signature, payment_mode } = req.body;
    const verification = razorpayService.verifyRazorpayPaymentSignature({
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });

    if (!verification.isValid) {
      return errorResponse(res, 400, verification.message || 'Razorpay payment signature verification failed.');
    }

    let booking = null;
    if (booking_id) {
      booking = await serviceBookingService.confirmBookingPayment(
        booking_id,
        {
          razorpay_order_id,
          razorpay_payment_id,
          razorpay_signature,
          payment_mode: payment_mode || 'razorpay',
        },
        req.user
      );
    }

    return successResponse(res, 200, 'Payment verified successfully.', {
      verified: true,
      booking_id: booking ? booking.id : (booking_id || null),
      razorpay_payment_id,
      is_sandbox: verification.is_sandbox || false,
      booking,
    });
  } catch (err) {
    return errorResponse(res, err.statusCode || 400, err.message || 'Payment verification failed.');
  }
};

export const handleRazorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const rawBody = req.rawBody || req.body;

    const isValid = razorpayService.verifyRazorpayWebhookSignature(rawBody, signature);
    if (!isValid) {
      return errorResponse(res, 400, 'Invalid Razorpay webhook signature.');
    }

    const event = typeof req.body === 'object' && !Buffer.isBuffer(req.body)
      ? req.body
      : JSON.parse(rawBody.toString('utf8'));

    const result = await serviceBookingService.handleRazorpayWebhookEvent(event);
    return successResponse(res, 200, 'Razorpay webhook processed successfully.', result);
  } catch (err) {
    console.error(`[Service Razorpay Webhook Error] ${err.message}`);
    return errorResponse(res, 500, err.message || 'Webhook processing failed.');
  }
};

export const payBooking = async (req, res) => {
  try {
    const updated = await serviceBookingService.confirmBookingPayment(req.params.id, req.body, req.user);
    return successResponse(res, 200, 'Payment recorded successfully.', updated);
  } catch (err) {
    return errorResponse(res, err.statusCode || 400, err.message || 'Failed to record payment.');
  }
};

export const refundBookingPayment = async (req, res) => {
  try {
    const updated = await serviceBookingService.refundBookingPayment(req.params.id, req.body, req.user);
    return successResponse(res, 200, 'Refund processed successfully.', updated);
  } catch (err) {
    return errorResponse(res, err.statusCode || 400, err.message || 'Failed to process refund.');
  }
};

