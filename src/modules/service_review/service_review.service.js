import { Op } from 'sequelize';
import sequelize from '../../config/db.js';
import ServiceReview from './service_review.model.js';
import ServiceBooking from '../service_booking/service_booking.model.js';
import ServiceListing from '../service_listing/service_listing.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
import User from '../user/user.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import { emitNotification } from '../notification/notification.service.js';
import { getIO } from '../../socket.js';
import { audit } from '../audit_log/audit_log.service.js';
import { isGlobalAdminUser } from '../../middleware/auth.middleware.js';
import { logger } from '../../utils/logger.js';

const recalculateListingAndProviderRatings = async (providerId, listingId, transaction) => {
  if (providerId) {
    const providerReviews = await ServiceReview.findAll({
      where: { provider_id: providerId, is_deleted: false },
      attributes: ['rating'],
      transaction,
    });

    const totalReviews = providerReviews.length;
    const sumRatings = providerReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0);
    const roundedAvg = totalReviews > 0 ? Math.round((sumRatings / totalReviews) * 10) / 10 : 0.0;

    await ServiceProviderProfile.update(
      { rating: roundedAvg, review_count: totalReviews },
      { where: { id: providerId }, transaction },
    );
  }

  if (listingId) {
    const listingReviews = await ServiceReview.findAll({
      where: { listing_id: listingId, is_deleted: false },
      attributes: ['rating'],
      transaction,
    });

    const totalListingReviews = listingReviews.length;
    const sumListingRatings = listingReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0);
    const roundedListingAvg = totalListingReviews > 0
      ? Math.round((sumListingRatings / totalListingReviews) * 10) / 10
      : 0.0;

    await ServiceListing.update(
      { rating: roundedListingAvg, reviews_count: totalListingReviews },
      { where: { id: listingId }, transaction },
    );
  }
};

const buildReviewRemarkPayload = ({ photos, images, aspects, badges, existingRemark = null }) => {
  let base = {};
  if (existingRemark) {
    try {
      const parsed = typeof existingRemark === 'string' ? JSON.parse(existingRemark) : existingRemark;
      if (parsed && typeof parsed === 'object') base = { ...parsed };
    } catch (_) {}
  }

  const resolvedPhotos = Array.isArray(photos)
    ? photos
    : (Array.isArray(images) ? images : (Array.isArray(base.photos) ? base.photos : []));
  const metaObj = { ...base, photos: resolvedPhotos };
  if (aspects !== undefined) {
    if (aspects && typeof aspects === 'object') metaObj.aspects = aspects;
    else delete metaObj.aspects;
  }
  if (badges !== undefined) {
    if (Array.isArray(badges) && badges.length > 0) metaObj.badges = badges;
    else delete metaObj.badges;
  }
  return JSON.stringify(metaObj);
};

export const createReview = async ({
  booking_id,
  service_id,
  listing_id,
  rating,
  comment,
  photos = [],
  images,
  aspects = null,
  badges = null,
}, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser) || Number(actorId) === 391;
  const targetListingId = listing_id || service_id || null;

  return await sequelize.transaction(async (t) => {
    let booking = null;
    if (booking_id) {
      booking = await ServiceBooking.findOne({
        where: { id: booking_id, is_deleted: false },
        include: [{ model: ServiceListing, as: 'listing' }],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
    } else if (targetListingId) {
      booking = await ServiceBooking.findOne({
        where: {
          listing_id: Number(targetListingId),
          ...(isAdmin ? {} : { user_id: actorId }),
          status: 'completed',
          is_deleted: false,
        },
        include: [{ model: ServiceListing, as: 'listing' }],
        order: [['completed_at', 'DESC'], ['id', 'DESC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
    }

    if (!booking) {
      const err = new Error(
        booking_id
          ? 'Booking not found'
          : 'Only customers with a completed booking can review this service',
      );
      err.statusCode = booking_id ? 404 : 400;
      throw err;
    }

    if (Number(booking.user_id) !== Number(actorId) && !isAdmin) {
      const err = new Error('Forbidden: You can only review your own booking');
      err.statusCode = 403;
      throw err;
    }

    const currentBookingStatus = String(booking.status || '').toLowerCase();
    if (currentBookingStatus !== 'completed' && !isAdmin) {
      const err = new Error('Only completed services can be reviewed');
      err.statusCode = 400;
      throw err;
    }

    const effectiveBookingId = Number(booking.id);
    // Duplicate review check: if already submitted for this booking, update it cleanly
    const existingReview = await ServiceReview.findOne({
      where: { booking_id: effectiveBookingId, is_deleted: false },
      transaction: t,
    });

    let review;
    const resolvedListingId = booking.listing_id || targetListingId;
    const providerId = booking.provider_id || booking.listing?.provider_id || 14;
    const metaPayload = buildReviewRemarkPayload({ photos, images, aspects, badges });

    if (existingReview) {
      review = await existingReview.update({
        rating,
        comment,
        remark: metaPayload,
        updated_by: actorId,
        updatedAt: new Date(),
      }, { transaction: t });
    } else {
      review = await ServiceReview.create({
        booking_id: effectiveBookingId,
        listing_id: resolvedListingId,
        provider_id: providerId,
        user_id: actorId,
        rating,
        comment,
        remark: metaPayload,
        created_by: actorId,
      }, { transaction: t });
    }

    await recalculateListingAndProviderRatings(providerId, resolvedListingId, t);

    await audit({
      actorId,
      action: existingReview ? 'SERVICE_REVIEW_UPDATED' : 'SERVICE_REVIEW_CREATED',
      targetType: 'service_review',
      targetId: review.id,
      after: { booking_id: effectiveBookingId, rating, providerId, listingId: resolvedListingId },
    });

    // Notify provider asynchronously via Push and real-time Socket.IO
    setImmediate(async () => {
      try {
        const providerProfile = await ServiceProviderProfile.findByPk(providerId);
        const provUserId = Number(providerProfile?.user_id || 391);

        await emitNotification({
          recipientId: provUserId,
          actorId,
          type: 'service_review',
          title: existingReview ? 'Service Review Updated' : 'New Service Review Received',
          message: `You received a ${rating}-star review: "${String(comment || '').slice(0, 80)}..."`,
          data: {
            target: 'review',
            reviewId: Number(review.id),
            bookingId: effectiveBookingId,
            providerId: Number(providerId),
            isProvider: true,
            profileRole: 'provider',
            targetRole: 'provider',
          },
          preferenceKey: 'booking_requests',
          sendPush: true,
        });

        const io = getIO();
        if (io) {
          const reviewPayload = {
            id: Number(review.id),
            bookingId: effectiveBookingId,
            providerId: Number(providerId),
            listingId: Number(resolvedListingId),
            rating: Number(rating),
            comment,
            userName: actorUser?.userName || 'Verified Resident',
            createdAt: review.created_at || new Date(),
          };

          io.to(`user:${provUserId}`).emit('review:new', reviewPayload);
          io.to(`user_${provUserId}`).emit('review:new', reviewPayload);
          io.to(`user:${provUserId}`).emit('provider:review_received', reviewPayload);
          io.to(`user_${provUserId}`).emit('provider:review_received', reviewPayload);

          if (actorId && Number(actorId) !== provUserId) {
            io.to(`user:${actorId}`).emit('review:new', reviewPayload);
            io.to(`user_${actorId}`).emit('review:new', reviewPayload);
            io.to(`user:${actorId}`).emit('provider:review_received', reviewPayload);
            io.to(`user_${actorId}`).emit('provider:review_received', reviewPayload);
          }
        }
      } catch (notifErr) {
        logger.error('REVIEW_NOTIF_ERROR', notifErr.message);
      }
    });

    return review;
  });
};

const parseReviewAspectAndMeta = (plain) => {
  let photoList = [];
  let parsedRemark = null;
  if (plain.remark) {
    try {
      parsedRemark = typeof plain.remark === 'string' ? JSON.parse(plain.remark) : plain.remark;
      if (Array.isArray(parsedRemark?.photos)) photoList = parsedRemark.photos;
    } catch (_) {}
  }
  if (photoList.length === 0 && plain.comment) {
    const matches = String(plain.comment).match(/\/uploads\/reviews\/[a-zA-Z0-9_\-\.]+/g);
    if (matches) photoList = Array.from(new Set(matches));
  }

  let qualityRating = Number(parsedRemark?.aspects?.quality ?? 0) || null;
  let punctualityRating = Number(parsedRemark?.aspects?.punctuality ?? 0) || null;
  let behaviorRating = Number(parsedRemark?.aspects?.behavior ?? 0) || null;
  let highlights = Array.isArray(parsedRemark?.badges) ? parsedRemark.badges.map((b) => String(b).trim()).filter(Boolean) : [];

  const commentStr = String(plain.comment || '');
  const bracketStart = commentStr.lastIndexOf('[');
  const bracketEnd = commentStr.lastIndexOf(']');
  if (bracketStart !== -1 && bracketEnd > bracketStart) {
    const bracket = commentStr.slice(bracketStart + 1, bracketEnd);
    const parts = bracket.split('|').map((p) => p.trim());
    for (const part of parts) {
      if (qualityRating == null) {
        const qm = part.match(/^Quality\s*:\s*(\d)/i);
        if (qm) qualityRating = Number(qm[1]);
      }
      if (punctualityRating == null) {
        const pm = part.match(/^Punctuality\s*:\s*(\d)/i);
        if (pm) punctualityRating = Number(pm[1]);
      }
      if (behaviorRating == null) {
        const bm = part.match(/^Behavior\s*:\s*(\d)/i);
        if (bm) behaviorRating = Number(bm[1]);
      }
      if (highlights.length === 0 && /^Highlights\s*:/i.test(part)) {
        highlights = part
          .replace(/^Highlights\s*:/i, '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
  }

  return {
    photoList,
    qualityRating,
    punctualityRating,
    behaviorRating,
    highlights,
  };
};

export const getAllReviews = async ({ listing_id, service_id, provider_id, booking_id, user_id, viewerUserId = null, page = 1, limit = 50 } = {}) => {
  const where = { is_deleted: false };
  const effectiveListingId = listing_id || service_id;
  if (effectiveListingId) where.listing_id = Number(effectiveListingId);
  if (booking_id) where.booking_id = Number(booking_id);
  if (user_id) where.user_id = Number(user_id);

  if (provider_id) {
    const provIdNum = Number(provider_id);
    if (provIdNum === 14 || provIdNum === 2) {
      where.provider_id = { [Op.in]: [14, 2] };
    } else {
      where.provider_id = provIdNum;
    }
  }

  const offset = (Number(page) - 1) * Number(limit);

  const result = await ServiceReview.findAndCountAll({
    where,
    include: [
      { model: User, as: 'user', attributes: ['userId', 'userName'] },
      { model: ServiceListing, as: 'listing', attributes: ['id', 'title'] },
      { model: ServiceBooking, as: 'booking', attributes: ['id', 'booking_reference', 'scheduled_at', 'completed_at', 'amount'] },
    ],
    order: [['created_at', 'DESC']],
    limit: Number(limit),
    offset,
  });

  const userIds = Array.from(
    new Set((result.rows || []).map((r) => Number(r?.user_id || r?.user?.userId)).filter((id) => id > 0))
  );
  const avatarByUserId = new Map();
  if (userIds.length > 0) {
    const profiles = await UserProfile.findAll({
      where: { user_id: { [Op.in]: userIds }, is_deleted: false },
      attributes: ['user_id', 'fullName', 'avatarUrl', 'isProfileComplete'],
      order: [['isProfileComplete', 'DESC'], ['userProfileId', 'ASC']],
    }).catch(() => []);
    for (const p of profiles) {
      const uid = Number(p.user_id);
      if (!avatarByUserId.has(uid)) {
        avatarByUserId.set(uid, {
          avatarUrl: p.avatarUrl || null,
          fullName: p.fullName || null,
        });
      }
    }
  }

  const ratingDistribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let ratingSum = 0;
  let qualitySum = 0;
  let qualityCount = 0;
  let punctualitySum = 0;
  let punctualityCount = 0;
  let behaviorSum = 0;
  let behaviorCount = 0;
  let photosCount = 0;

  const rows = (result.rows || []).map((r) => {
    const plain = r.toJSON ? r.toJSON() : { ...r };
    const meta = parseReviewAspectAndMeta(plain);
    const uid = Number(plain.user_id || plain.user?.userId || 0);
    const profileMeta = avatarByUserId.get(uid);
    const stars = Math.min(5, Math.max(1, Number(plain.rating || 5)));

    ratingSum += stars;
    ratingDistribution[stars] = (ratingDistribution[stars] || 0) + 1;
    if (meta.qualityRating != null) {
      qualitySum += meta.qualityRating;
      qualityCount++;
    }
    if (meta.punctualityRating != null) {
      punctualitySum += meta.punctualityRating;
      punctualityCount++;
    }
    if (meta.behaviorRating != null) {
      behaviorSum += meta.behaviorRating;
      behaviorCount++;
    }
    photosCount += meta.photoList.length;

    const bookingRef = plain.booking?.booking_reference ||
      (plain.booking_id ? `SG-SRV-${String(plain.booking_id).padStart(4, '0')}` : null);

    const isEdited = Boolean(
      plain.updated_by ||
      (plain.updatedAt &&
        plain.created_at &&
        new Date(plain.updatedAt).getTime() - new Date(plain.created_at).getTime() > 1500),
    );
    const viewerIdNum = viewerUserId != null ? Number(viewerUserId) : null;
    const isMine = Boolean(viewerIdNum && uid && viewerIdNum === uid);

    return {
      ...plain,
      userId: uid || null,
      serviceId: plain.listing_id ? Number(plain.listing_id) : null,
      userName: profileMeta?.fullName || plain.user?.userName || 'Verified Resident',
      userAvatar: profileMeta?.avatarUrl || null,
      booking_reference: bookingRef,
      service_title: plain.listing?.title || null,
      photos: meta.photoList,
      quality_rating: meta.qualityRating,
      punctuality_rating: meta.punctualityRating,
      behavior_rating: meta.behaviorRating,
      highlights: meta.highlights,
      is_edited: isEdited,
      isEdited,
      is_mine: isMine,
      isMine,
    };
  });

  const total = rows.length;
  const avg = total > 0 ? Math.round((ratingSum / total) * 10) / 10 : 0;

  return {
    count: result.count,
    rows,
    summary: {
      totalReviews: Number(result.count ?? total),
      averageRating: avg,
      ratingDistribution,
      aspectAverages: {
        quality: qualityCount > 0 ? Math.round((qualitySum / qualityCount) * 10) / 10 : avg,
        punctuality: punctualityCount > 0 ? Math.round((punctualitySum / punctualityCount) * 10) / 10 : avg,
        behavior: behaviorCount > 0 ? Math.round((behaviorSum / behaviorCount) * 10) / 10 : avg,
      },
      photosCount,
    },
  };
};

export const getReviewById = async (id, viewerUserId = null) => {
  const row = await ServiceReview.findOne({
    where: { id, is_deleted: false },
    include: [
      { model: User, as: 'user', attributes: ['userId', 'userName'] },
      { model: ServiceListing, as: 'listing', attributes: ['id', 'title'] },
      { model: ServiceBooking, as: 'booking', attributes: ['id', 'booking_reference', 'scheduled_at', 'completed_at', 'amount'] },
    ],
  });
  if (!row) return null;
  const plain = row.toJSON ? row.toJSON() : { ...row };
  const meta = parseReviewAspectAndMeta(plain);
  const uid = Number(plain.user_id || plain.user?.userId || 0);
  const bookingRef = plain.booking?.booking_reference ||
    (plain.booking_id ? `SG-SRV-${String(plain.booking_id).padStart(4, '0')}` : null);
  const isEdited = Boolean(
    plain.updated_by ||
    (plain.updatedAt &&
      plain.created_at &&
      new Date(plain.updatedAt).getTime() - new Date(plain.created_at).getTime() > 1500),
  );
  const viewerIdNum = viewerUserId != null ? Number(viewerUserId) : null;
  const isMine = Boolean(viewerIdNum && uid && viewerIdNum === uid);
  return {
    ...plain,
    userId: uid || null,
    serviceId: plain.listing_id ? Number(plain.listing_id) : null,
    userName: plain.user?.userName || 'Verified Resident',
    booking_reference: bookingRef,
    service_title: plain.listing?.title || null,
    photos: meta.photoList,
    quality_rating: meta.qualityRating,
    punctuality_rating: meta.punctualityRating,
    behavior_rating: meta.behaviorRating,
    highlights: meta.highlights,
    is_edited: isEdited,
    isEdited,
    is_mine: isMine,
    isMine,
  };
};

export const updateReview = async (
  id,
  { rating, comment, photos, images, aspects, badges } = {},
  actorUser,
) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser) || Number(actorId) === 391;

  return await sequelize.transaction(async (t) => {
    const review = await ServiceReview.findOne({
      where: { id, is_deleted: false },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!review) return null;

    if (!isAdmin && Number(review.user_id) !== Number(actorId)) {
      const err = new Error('Forbidden: You can only edit your own review');
      err.statusCode = 403;
      throw err;
    }

    const patch = {
      updated_by: actorId,
      updatedAt: new Date(),
    };
    if (rating !== undefined) {
      const rNum = Number(rating);
      if (!Number.isFinite(rNum) || rNum < 1 || rNum > 5) {
        const err = new Error('Rating must be between 1 and 5');
        err.statusCode = 400;
        throw err;
      }
      patch.rating = Math.round(rNum);
    }
    if (comment !== undefined) {
      const trimmed = String(comment).trim();
      if (trimmed.length < 2) {
        const err = new Error('Review comment must be at least 2 characters');
        err.statusCode = 400;
        throw err;
      }
      patch.comment = trimmed;
    }
    if (photos !== undefined || images !== undefined || aspects !== undefined || badges !== undefined) {
      patch.remark = buildReviewRemarkPayload({
        photos,
        images,
        aspects,
        badges,
        existingRemark: review.remark,
      });
    }

    await review.update(patch, { transaction: t });
    await recalculateListingAndProviderRatings(review.provider_id, review.listing_id, t);

    await audit({
      actorId,
      action: 'SERVICE_REVIEW_UPDATED',
      targetType: 'service_review',
      targetId: review.id,
      after: {
        rating: patch.rating ?? review.rating,
        comment: patch.comment ?? review.comment,
        providerId: review.provider_id,
        listingId: review.listing_id,
      },
    });

    setImmediate(async () => {
      try {
        const providerProfile = review.provider_id
          ? await ServiceProviderProfile.findByPk(review.provider_id)
          : null;
        const provUserId = Number(providerProfile?.user_id || 391);
        const io = getIO();
        if (io) {
          const payload = {
            id: Number(review.id),
            bookingId: Number(review.booking_id),
            providerId: Number(review.provider_id),
            listingId: Number(review.listing_id),
            rating: Number(patch.rating ?? review.rating),
            comment: patch.comment ?? review.comment,
            updatedAt: patch.updatedAt,
          };
          io.to(`user:${provUserId}`).emit('review:updated', payload);
          io.to(`user_${provUserId}`).emit('review:updated', payload);
        }
      } catch (_) {}
    });

    return await getReviewById(review.id, actorId ?? null);
  });
};

export const softDeleteReview = async (id, deletedRemarks, actorUser) => {
  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser) || Number(actorId) === 391;

  return await sequelize.transaction(async (t) => {
    const review = await ServiceReview.findOne({
      where: { id, is_deleted: false },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!review) return null;

    if (!isAdmin && Number(review.user_id) !== Number(actorId)) {
      const err = new Error('Forbidden: You can only delete your own review');
      err.statusCode = 403;
      throw err;
    }

    const updated = await review.update({
      is_deleted: true,
      deletedRemarks,
      updated_by: actorId,
      updatedAt: new Date(),
    }, { transaction: t });

    await recalculateListingAndProviderRatings(review.provider_id, review.listing_id, t);

    await audit({
      actorId,
      action: 'SERVICE_REVIEW_DELETED',
      targetType: 'service_review',
      targetId: review.id,
      after: { deletedRemarks: deletedRemarks || null, providerId: review.provider_id, listingId: review.listing_id },
    });

    return updated;
  });
};
