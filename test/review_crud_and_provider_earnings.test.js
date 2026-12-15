import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import sequelize from '../src/config/db.js';
import AuditLog from '../src/modules/audit_log/audit_log.model.js';
import ServiceReview from '../src/modules/service_review/service_review.model.js';
import ServiceBooking from '../src/modules/service_booking/service_booking.model.js';
import ServiceListing from '../src/modules/service_listing/service_listing.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import UserProfile from '../src/modules/userProfile/userProfile.model.js';
import BusinessReview from '../src/modules/business_review/business_review.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';

import {
  createReview as createServiceReview,
  getAllReviews as getAllServiceReviews,
  getReviewById as getServiceReviewById,
  updateReview as updateServiceReview,
  softDeleteReview as deleteServiceReview,
} from '../src/modules/service_review/service_review.service.js';
import {
  updateReview as updateBusinessReview,
  softDeleteReview as deleteBusinessReview,
  getReviewById as getBusinessReviewById,
} from '../src/modules/business_review/business_review.service.js';
import {
  getMyOverviewStats,
  getMyEarnings,
} from '../src/modules/service_provider_profile/service_provider_profile.service.js';

describe('Enterprise Review CRUD & Provider Earnings Suite', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it('service_review supports create by service_id, update with rating recalc, and delete with ownership guard', async () => {
    const providerUpdates = [];
    const listingUpdates = [];
    let reviewRatingsInDb = [{ rating: 5 }];

    const mockBooking = {
      id: 901,
      user_id: 42,
      listing_id: 12,
      provider_id: 14,
      status: 'completed',
      listing: { provider_id: 14 },
    };

    const reviewRecord = {
      id: 77,
      booking_id: 901,
      listing_id: 12,
      provider_id: 14,
      user_id: 42,
      rating: 5,
      comment: 'Initial service feedback',
      remark: JSON.stringify({ photos: ['/uploads/reviews/a.jpg'], aspects: { quality: 5 }, badges: ['Prompt'] }),
      created_at: new Date('2026-12-10T10:00:00Z'),
      updatedAt: new Date('2026-12-10T10:00:00Z'),
      updated_by: null,
      is_deleted: false,
      user: { userId: 42, userName: 'Pawan' },
      listing: { id: 12, title: 'AC Jet Wash' },
      booking: { id: 901, booking_reference: 'SG-SRV-0901' },
      toJSON() {
        return { ...this, user: this.user, listing: this.listing, booking: this.booking };
      },
      async update(patch) {
        Object.assign(this, patch);
        return this;
      },
    };

    mock.method(sequelize, 'transaction', async (cb) => {
      const fakeTx = { LOCK: { UPDATE: 'UPDATE' } };
      return cb(fakeTx);
    });
    mock.method(AuditLog, 'create', async () => ({}));
    mock.method(ServiceBooking, 'findOne', async () => mockBooking);
    mock.method(ServiceReview, 'findOne', async (opts) => {
      if (opts?.where?.booking_id === 901 && opts?.where?.id === undefined) {
        // Not created yet during create test if comment isn't updated yet
        return reviewRecord._created ? reviewRecord : null;
      }
      if (Number(opts?.where?.id) === 77 && !reviewRecord.is_deleted) {
        return reviewRecord;
      }
      return null;
    });
    mock.method(ServiceReview, 'create', async (data) => {
      reviewRecord._created = true;
      Object.assign(reviewRecord, data);
      return reviewRecord;
    });
    mock.method(ServiceReview, 'findAll', async () => reviewRatingsInDb);
    mock.method(ServiceProviderProfile, 'update', async (vals) => {
      providerUpdates.push(vals);
      return [1];
    });
    mock.method(ServiceListing, 'update', async (vals) => {
      listingUpdates.push(vals);
      return [1];
    });

    // 1. Create using service_id fallback to latest completed booking
    const created = await createServiceReview(
      { service_id: 12, rating: 5, comment: 'Initial service feedback' },
      { id: 42, userName: 'Pawan' },
    );
    assert.equal(created.id, 77);
    assert.equal(providerUpdates[0].review_count, 1);
    assert.equal(listingUpdates[0].reviews_count, 1);

    // 2. Unauthorized user CANNOT edit
    await assert.rejects(
      () => updateServiceReview(77, { rating: 1, comment: 'Hijacked edit' }, { id: 99, userRole: 'resident' }),
      (err) => err.statusCode === 403,
    );

    // 3. Author edits rating -> 3, provider & listing ratings recalculate
    reviewRatingsInDb = [{ rating: 3 }, { rating: 5 }];
    const updated = await updateServiceReview(
      77,
      { rating: 3, comment: 'Updated detailed review', badges: ['Transparent Pricing'] },
      { id: 42, userRole: 'resident' },
    );
    assert.equal(updated.rating, 3);
    assert.equal(updated.comment, 'Updated detailed review');
    assert.equal(updated.is_edited, true);
    assert.equal(updated.userId, 42);
    assert.equal(providerUpdates[1].rating, 4);
    assert.equal(providerUpdates[1].review_count, 2);

    // 4. Delete enforces numeric author match even when actorId is numeric string, then recalculates rating
    await assert.rejects(
      () => deleteServiceReview(77, 'Not mine', { id: 99, userRole: 'resident' }),
      (err) => err.statusCode === 403,
    );

    reviewRatingsInDb = [{ rating: 5 }];
    const deleted = await deleteServiceReview(77, 'Removed by user', { id: '42', userRole: 'resident' });
    assert.equal(deleted.is_deleted, true);
    assert.equal(providerUpdates[2].rating, 5);
    assert.equal(providerUpdates[2].review_count, 1);
    assert.equal(listingUpdates[2].rating, 5);
    assert.equal(listingUpdates[2].reviews_count, 1);

    // Ensure getAllReviews exposes userId, is_edited & viewer-aware is_mine
    reviewRecord.is_deleted = false;
    mock.method(ServiceReview, 'findAndCountAll', async () => ({ count: 1, rows: [reviewRecord] }));
    mock.method(UserProfile, 'findAll', async () => []);
    const listRes = await getAllServiceReviews({ listing_id: 12, viewerUserId: 42 });
    assert.equal(listRes.rows[0].userId, 42);
    assert.equal(listRes.rows[0].serviceId, 12);
    assert.equal(listRes.rows[0].is_edited, true);
    assert.equal(listRes.rows[0].is_mine, true);
    assert.equal(listRes.rows[0].isMine, true);

    const otherListRes = await getAllServiceReviews({ listing_id: 12, viewerUserId: 99 });
    assert.equal(otherListRes.rows[0].is_mine, false);
    assert.equal(otherListRes.rows[0].isMine, false);

    const mineSingle = await getServiceReviewById(77, 42);
    const otherSingle = await getServiceReviewById(77, 99);
    assert.equal(mineSingle.is_mine, true);
    assert.equal(otherSingle.is_mine, false);
  });

  it('business_review updateReview & softDeleteReview validate rating, author ownership, and isEdited flag', async () => {
    const revRow = {
      id: 501,
      business_id: 8,
      user_id: 21,
      rating: 4,
      comment: 'Good groceries',
      created_at: new Date('2026-12-10T08:00:00Z'),
      updatedAt: new Date('2026-12-10T08:00:00Z'),
      updated_by: null,
      is_deleted: false,
      user: { userId: 21, userName: 'Ananya' },
      business: { id: 8, businessName: 'Gupta Kirana' },
      toJSON() {
        return { ...this };
      },
      async update(patch) {
        Object.assign(this, patch);
        return this;
      },
    };

    mock.method(BusinessReview, 'findOne', async (opts) => {
      if (Number(opts?.where?.id) === 501 && !revRow.is_deleted) return revRow;
      return null;
    });
    mock.method(BusinessProfile, 'findOne', async () => ({ id: 8, businessName: 'Gupta Kirana' }));

    await assert.rejects(
      () => updateBusinessReview(501, { rating: 2, comment: 'Nope' }, { id: 99, userRole: 'resident' }),
      (err) => err.statusCode === 403,
    );

    await assert.rejects(
      () => updateBusinessReview(501, { rating: 9, comment: 'Too high' }, { id: 21, userRole: 'resident' }),
      (err) => err.statusCode === 400,
    );

    const updated = await updateBusinessReview(
      501,
      { rating: 5, comment: 'Even better service now!' },
      { id: 21, userRole: 'resident' },
    );
    assert.equal(updated.rating, 5);
    assert.equal(updated.comment, 'Even better service now!');
    assert.equal(updated.userId, 21);
    assert.equal(updated.isEdited, true);

    await assert.rejects(
      () => deleteBusinessReview(501, 'Not owner', null, { id: 99, userRole: 'resident' }),
      (err) => err.statusCode === 403,
    );

    const softDeleted = await deleteBusinessReview(501, 'Clean removal', null, { id: 21, userRole: 'resident' });
    assert.equal(softDeleted.is_deleted, true);
    assert.equal(await getBusinessReviewById(501), null);
  });

  it('reconciles getMyOverviewStats with getMyEarnings and surfaces live active & pending counts on Today', async () => {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
    const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);

    const mockBookings = [
      {
        id: 1,
        status: 'completed',
        amount: '1180.00',
        payment_mode: 'online',
        payment_status: 'paid',
        completed_at: now,
        created_at: now,
        updatedAt: now,
        price_snapshot: {
          subtotal: 1000,
          platform_commission: 100,
          tax_amount: 180,
          provider_earnings: 900,
        },
        listing: { id: 5, title: 'AC Repair', category: { serviceCategoryName: 'Cooling' } },
        user: { userId: 100, userName: 'Rahul' },
        timelines: [],
      },
      {
        id: 2,
        status: 'completed',
        amount: '590.00',
        payment_mode: 'online',
        payment_status: 'refunded',
        completed_at: now,
        created_at: now,
        updatedAt: now,
        price_snapshot: { subtotal: 500, platform_commission: 50, provider_earnings: 450 },
        listing: { id: 5, title: 'Cancelled/Refunded Job' },
        user: { userId: 101, userName: 'Meera' },
        timelines: [],
      },
      {
        id: 3,
        status: 'in_progress',
        amount: '750.00',
        payment_mode: 'cod',
        payment_status: 'pending',
        scheduled_at: yesterday,
        created_at: yesterday,
        updatedAt: yesterday,
        listing: { id: 6, title: 'Wiring Check' },
        user: { userId: 102, userName: 'Vikas' },
        timelines: [],
      },
      {
        id: 4,
        status: 'confirmed',
        amount: '500.00',
        payment_mode: 'cod',
        payment_status: 'pending',
        scheduled_at: tomorrow,
        created_at: yesterday,
        updatedAt: yesterday,
        listing: { id: 6, title: 'Fan Install' },
        user: { userId: 103, userName: 'Neha' },
        timelines: [],
      },
      {
        id: 5,
        status: 'pending',
        amount: '400.00',
        payment_mode: 'cod',
        payment_status: 'pending',
        scheduled_at: tomorrow,
        created_at: yesterday,
        updatedAt: yesterday,
        listing: { id: 6, title: 'Socket Fix' },
        user: { userId: 104, userName: 'Amit' },
        timelines: [],
      },
    ];

    mock.method(ServiceProviderProfile, 'findOne', async () => ({
      id: 14,
      user_id: 55,
      rating: 4.8,
      bank_account_number: '123456789012',
      bank_name: 'HDFC',
    }));
    mock.method(ServiceListing, 'count', async () => 2);
    mock.method(ServiceBooking, 'findAll', async () => mockBookings);

    const overview = await getMyOverviewStats(55);
    const earnings = await getMyEarnings(55, { period: 'today' });

    // Refunded job excluded from both overview & earnings totals (exact parity)
    assert.equal(overview.netEarnings, 900);
    assert.equal(overview.earnings, 1180);
    assert.equal(earnings.totalNetEarnings, 900);
    assert.equal(earnings.totalGrossEarnings, 1180);
    assert.equal(overview.completedBookings, 2);
    assert.equal(overview.activeBookings, 1); // in_progress
    assert.equal(overview.upcomingBookings, 2); // in_progress + confirmed
    assert.equal(overview.pendingBookings, 1);

    // Today's summary still surfaces live in-execution job + full live active/pending counts
    assert.equal(earnings.summaries.today.activeBookings >= 1, true);
    assert.equal(earnings.summaries.today.liveActiveBookings, 2);
    assert.equal(earnings.summaries.today.livePendingBookings, 1);
    assert.equal(earnings.liveCounts.activeBookings, 2);
    assert.equal(earnings.liveCounts.pendingBookings, 1);
    assert.equal(earnings.liveCounts.completedBookings, 2);
    assert.equal(earnings.liveCounts.totalBookings, 5);
  });
});
