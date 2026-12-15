import { fn, col } from 'sequelize';
import sequelize from '../../config/db.js';
import BusinessReview from './business_review.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import User from '../user/user.model.js';
import { emitNotification } from '../notification/notification.service.js';
import { isGlobalAdminUser } from '../../middleware/auth.middleware.js';

const USER_PUBLIC_ATTRS = ['userId', 'userName', 'email'];

let reviewSchemaPromise = null;
export const ensureBusinessReviewSchemaReady = async () => {
  if (!reviewSchemaPromise) {
    reviewSchemaPromise = (async () => {
      try {
        if (sequelize.getDialect && sequelize.getDialect() !== 'mysql') return;
        const [cols] = await sequelize.query('SHOW COLUMNS FROM business_reviews');
        const existing = new Set((cols || []).map((c) => String(c.Field).toLowerCase()));
        const additions = [
          ['photos', 'JSON NULL'],
          ['aspects', 'JSON NULL'],
          ['highlights', 'JSON NULL'],
          ['reply_text', 'TEXT NULL'],
          ['replied_at', 'DATETIME NULL'],
          ['replied_by', 'BIGINT NULL'],
        ];
        for (const [colName, colDef] of additions) {
          if (!existing.has(colName)) {
            await sequelize.query(`ALTER TABLE business_reviews ADD COLUMN ${colName} ${colDef}`);
          }
        }
      } catch (_) {}
    })();
  }
  return reviewSchemaPromise;
};

const parseJsonField = (raw, fallback) => {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch (_) {
    return fallback;
  }
};

const formatReview = (inst, viewerUserId = null) => {
  if (!inst) return null;
  const r = inst.toJSON ? inst.toJSON() : { ...inst };
  const created = r.created_at ?? r.createdAt ?? null;
  const updated = r.updatedAt ?? r.updated_at ?? null;
  const isEdited = Boolean(
    r.updated_by ||
    (created && updated && new Date(updated).getTime() - new Date(created).getTime() > 1500),
  );
  const reviewUserId =
    r.user_id != null
      ? Number(r.user_id)
      : (r.user?.userId != null ? Number(r.user.userId) : null);
  const viewerIdNum = viewerUserId != null ? Number(viewerUserId) : null;
  const isMine = Boolean(viewerIdNum && reviewUserId && viewerIdNum === reviewUserId);
  const photos = parseJsonField(r.photos, []);
  const aspects = parseJsonField(r.aspects, null);
  const highlights = parseJsonField(r.highlights, []);
  const replyText = r.reply_text ?? r.replyText ?? null;
  const repliedAt = r.replied_at ?? r.repliedAt ?? null;
  return {
    ...r,
    businessId: Number(r.business_id),
    userId: reviewUserId,
    user_id: reviewUserId,
    userName: r.user?.userName || 'SmartGali Resident',
    photos: Array.isArray(photos) ? photos : [],
    aspects: aspects && typeof aspects === 'object' ? aspects : null,
    highlights: Array.isArray(highlights) ? highlights : [],
    reply_text: replyText,
    replyText: replyText,
    replied_at: repliedAt,
    repliedAt: repliedAt,
    createdAt: created,
    updatedAt: updated,
    isEdited,
    is_edited: isEdited,
    isMine,
    is_mine: isMine,
  };
};

export const createReview = async (reviewData = {}) => {
  await ensureBusinessReviewSchemaReady();
  const businessId = Number(reviewData.business_id ?? reviewData.businessId);
  const userId = Number(reviewData.user_id ?? reviewData.userId);
  const rating = Number(reviewData.rating);

  if (!Number.isInteger(businessId) || businessId <= 0) {
    throw new Error('Valid business_id is required.');
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error('Valid user_id is required to submit a review.');
  }
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    throw new Error('Rating must be between 1 and 5.');
  }

  const photos = Array.isArray(reviewData.photos) ? reviewData.photos.filter(Boolean) : [];
  const highlights = Array.isArray(reviewData.highlights ?? reviewData.badges)
    ? (reviewData.highlights ?? reviewData.badges).filter(Boolean)
    : [];
  const aspects =
    reviewData.aspects && typeof reviewData.aspects === 'object' ? reviewData.aspects : null;
  const roundedRating = Math.round(rating);
  const trimmedComment = reviewData.comment?.toString().trim() || null;

  // Enterprise duplicate-review protection: update the user's existing active review in place
  const existing =
    reviewData.allowMultiple === true
      ? null
      : await BusinessReview.findOne({
          where: { business_id: businessId, user_id: userId, is_deleted: false },
          order: [['id', 'DESC']],
        });

  let savedRow;
  let wasUpdated = false;
  if (existing && typeof existing.update === 'function') {
    wasUpdated = true;
    await existing.update({
      rating: roundedRating,
      comment: trimmedComment,
      photos: photos.length > 0 ? photos : (existing.photos ?? null),
      highlights: highlights.length > 0 ? highlights : (existing.highlights ?? null),
      aspects: aspects ?? existing.aspects ?? null,
      updated_by: userId,
      updatedAt: new Date(),
    });
    savedRow = existing;
  } else {
    savedRow = await BusinessReview.create({
      business_id: businessId,
      user_id: userId,
      rating: roundedRating,
      comment: trimmedComment,
      photos: photos.length > 0 ? photos : null,
      highlights: highlights.length > 0 ? highlights : null,
      aspects,
      created_by: reviewData.created_by ?? userId,
      created_at: new Date(),
      updatedAt: new Date(),
    });
  }
  const fullReview = await getReviewById(savedRow.id, userId);

  // Notify business owner of the new or updated customer review (non-blocking)
  try {
    const biz = await BusinessProfile.findOne({
      where: { id: businessId, is_deleted: false },
      attributes: ['id', 'userId', 'businessName'],
    });
    if (biz?.userId) {
      const reviewerName = fullReview?.userName || 'A customer';
      const commentPart = savedRow.comment ? `: "${savedRow.comment.slice(0, 120)}"` : '';
      await emitNotification({
        recipientId: biz.userId,
        actorId: userId,
        type: 'business_review',
        title: wasUpdated
          ? `Updated ${savedRow.rating}★ Store Review`
          : `New ${savedRow.rating}★ Store Review`,
        message: `${reviewerName} rated ${biz.businessName || 'your store'} ${savedRow.rating}/5${commentPart}`,
        data: {
          profileRole: 'business',
          targetRole: 'business',
          businessId,
          reviewId: savedRow.id,
          rating: savedRow.rating,
          target: 'business_review',
        },
        preferenceKey: 'customer_messages',
        sendPush: true,
      });
    }
  } catch (_) {}

  return fullReview;
};

export const getAllReviews = async (filters = {}, viewerUserId = null) => {
  await ensureBusinessReviewSchemaReady();
  const where = { is_deleted: false };
  const bizId = Number(filters.business_id ?? filters.businessId);
  if (Number.isInteger(bizId) && bizId > 0) {
    where.business_id = bizId;
  }
  const uId = Number(filters.user_id ?? filters.userId);
  if (Number.isInteger(uId) && uId > 0) {
    where.user_id = uId;
  }

  const rows = await BusinessReview.findAll({
    where,
    include: [
      { model: BusinessProfile, as: 'business', attributes: ['id', 'businessName'], required: false },
      { model: User, as: 'user', attributes: USER_PUBLIC_ATTRS, required: false },
    ],
    order: [['id', 'DESC']],
  });
  return rows.map((row) => formatReview(row, viewerUserId));
};

export const getReviewsByBusinessId = async (businessId, viewerUserId = null) => {
  const bId = Number(businessId);
  if (!Number.isInteger(bId) || bId <= 0) {
    throw new Error('Valid businessId is required.');
  }
  const items = await getAllReviews({ business_id: bId }, viewerUserId);
  const breakdownRows = await BusinessReview.findAll({
    attributes: ['rating', [fn('COUNT', col('id')), 'cnt']],
    where: { business_id: bId, is_deleted: false },
    group: ['rating'],
    raw: true,
  });
  const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let totalCount = 0;
  let weightedSum = 0;
  for (const row of breakdownRows) {
    const star = Number(row.rating);
    const cnt = Number(row.cnt || 0);
    if (star >= 1 && star <= 5) {
      breakdown[star] = cnt;
      totalCount += cnt;
      weightedSum += star * cnt;
    }
  }
  const avg = totalCount > 0 ? Number((weightedSum / totalCount).toFixed(1)) : null;
  return {
    items,
    summary: {
      business_id: bId,
      rating: avg,
      review_count: totalCount,
      breakdown,
    },
  };
};

export const getReviewById = async (id, viewerUserId = null) => {
  const review = await BusinessReview.findOne({
    where: { id, is_deleted: false },
    include: [
      { model: BusinessProfile, as: 'business', attributes: ['id', 'businessName'], required: false },
      { model: User, as: 'user', attributes: USER_PUBLIC_ATTRS, required: false },
    ],
  });
  return formatReview(review, viewerUserId);
};

export const updateReview = async (id, updateData = {}, actorUser = null) => {
  await ensureBusinessReviewSchemaReady();
  const review = await BusinessReview.findOne({ where: { id, is_deleted: false } });
  if (!review) return null;

  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser);
  if (actorUser && !isAdmin && Number(review.user_id) !== Number(actorId)) {
    const err = new Error('Forbidden: You can only edit your own review');
    err.statusCode = 403;
    throw err;
  }

  const patch = {
    updated_by: actorId ?? updateData.updated_by ?? review.updated_by,
    updatedAt: new Date(),
  };

  if (updateData.rating !== undefined) {
    const ratingNum = Number(updateData.rating);
    if (!Number.isFinite(ratingNum) || ratingNum < 1 || ratingNum > 5) {
      const err = new Error('Rating must be between 1 and 5.');
      err.statusCode = 400;
      throw err;
    }
    patch.rating = Math.round(ratingNum);
  }

  if (updateData.comment !== undefined) {
    const trimmed = updateData.comment?.toString().trim() ?? '';
    if (!trimmed) {
      const err = new Error('Review comment cannot be empty.');
      err.statusCode = 400;
      throw err;
    }
    patch.comment = trimmed;
  }

  if (updateData.photos !== undefined) {
    patch.photos = Array.isArray(updateData.photos) ? updateData.photos.filter(Boolean) : [];
  }
  if (updateData.highlights !== undefined || updateData.badges !== undefined) {
    const h = updateData.highlights ?? updateData.badges;
    patch.highlights = Array.isArray(h) ? h.filter(Boolean) : [];
  }
  if (updateData.aspects !== undefined) {
    patch.aspects = updateData.aspects && typeof updateData.aspects === 'object' ? updateData.aspects : null;
  }

  await review.update(patch);
  return await getReviewById(review.id, actorId ?? review.user_id ?? null);
};

export const replyToReview = async (id, replyText, actorUser = null) => {
  await ensureBusinessReviewSchemaReady();
  const review = await BusinessReview.findOne({ where: { id, is_deleted: false } });
  if (!review) return null;

  const trimmed = String(replyText || '').trim();
  if (!trimmed) {
    const err = new Error('Reply text cannot be empty.');
    err.statusCode = 400;
    throw err;
  }

  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser);
  const biz = await BusinessProfile.findOne({
    where: { id: review.business_id, is_deleted: false },
    attributes: ['id', 'userId', 'businessName'],
  });
  if (actorUser && !isAdmin && Number(biz?.userId) !== Number(actorId)) {
    const err = new Error('Forbidden: Only the business owner can reply to reviews');
    err.statusCode = 403;
    throw err;
  }

  await review.update({
    reply_text: trimmed,
    replied_at: new Date(),
    replied_by: actorId || null,
    updatedAt: new Date(),
  });

  if (review.user_id) {
    emitNotification({
      recipientId: review.user_id,
      actorId: actorId || null,
      type: 'business_review_reply',
      title: `${biz?.businessName || 'Store Owner'} replied to your review`,
      message: trimmed.slice(0, 140),
      data: {
        profileRole: 'resident',
        targetRole: 'resident',
        businessId: Number(review.business_id),
        reviewId: Number(review.id),
        target: 'business_review',
      },
      sendPush: true,
    }).catch(() => {});
  }

  return await getReviewById(review.id, actorId ?? null);
};

export const softDeleteReview = async (id, deletedRemarks, updated_by, actorUser = null) => {
  const review = await BusinessReview.findOne({ where: { id, is_deleted: false } });
  if (!review) return null;

  const actorId = actorUser?.id || actorUser?.userId;
  const isAdmin = isGlobalAdminUser(actorUser);
  if (actorUser && !isAdmin && Number(review.user_id) !== Number(actorId)) {
    const err = new Error('Forbidden: You can only delete your own review');
    err.statusCode = 403;
    throw err;
  }

  return await review.update({
    is_deleted: true,
    deletedRemarks,
    updated_by: actorId ?? updated_by,
    updatedAt: new Date(),
  });
};
