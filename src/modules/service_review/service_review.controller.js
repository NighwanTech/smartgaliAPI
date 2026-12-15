import { successResponse, errorResponse } from '../../utils/response.js';
import * as serviceReviewService from './service_review.service.js';

export const uploadReviewPhoto = async (req, res, next) => {
  try {
    if (!req.file) {
      return errorResponse(res, 400, 'No photo uploaded. Please select an image file.');
    }
    const relativeUrl = `/uploads/reviews/${req.file.filename}`;
    return successResponse(res, 201, 'Review photo uploaded successfully', {
      url: relativeUrl,
      filename: req.file.filename,
      size: req.file.size,
    });
  } catch (error) {
    next(error);
  }
};

export const createReview = async (req, res, next) => {
  try {
    const review = await serviceReviewService.createReview(req.body, req.user);
    const actorId = req.user?.id ?? req.user?.userId ?? null;
    const payload = review?.toJSON ? review.toJSON() : { ...review };
    const rUid = payload.user_id != null ? Number(payload.user_id) : (actorId != null ? Number(actorId) : null);
    const enriched = {
      ...payload,
      userId: rUid,
      is_mine: Boolean(actorId && rUid && Number(actorId) === rUid),
      isMine: Boolean(actorId && rUid && Number(actorId) === rUid),
    };
    return successResponse(res, 201, 'Service review submitted successfully', enriched);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

export const getAllReviews = async (req, res, next) => {
  try {
    const viewerUserId = req.user?.id ?? req.user?.userId ?? null;
    const result = await serviceReviewService.getAllReviews({
      ...req.query,
      viewerUserId,
    });
    const rows = result.rows || result;
    return successResponse(res, 200, 'Service reviews fetched successfully', rows, {
      total: result.count !== undefined ? result.count : rows.length,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 50,
      rows: rows,
      ...(result.summary ? { summary: result.summary } : {}),
    });
  } catch (error) {
    next(error);
  }
};

export const getReviewById = async (req, res, next) => {
  try {
    const viewerUserId = req.user?.id ?? req.user?.userId ?? null;
    const review = await serviceReviewService.getReviewById(req.params.id, viewerUserId);
    if (!review) {
      return errorResponse(res, 404, 'Service review not found');
    }
    return successResponse(res, 200, 'Service review fetched successfully', review);
  } catch (error) {
    next(error);
  }
};

export const updateReview = async (req, res, next) => {
  try {
    const review = await serviceReviewService.updateReview(req.params.id, req.body, req.user);
    if (!review) {
      return errorResponse(res, 404, 'Service review not found');
    }
    return successResponse(res, 200, 'Service review updated successfully', review);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

export const deleteReview = async (req, res, next) => {
  try {
    const { deletedRemarks } = req.body || {};
    const deleted = await serviceReviewService.softDeleteReview(req.params.id, deletedRemarks, req.user);
    if (!deleted) {
      return errorResponse(res, 404, 'Service review not found');
    }
    return successResponse(res, 200, 'Service review deleted successfully', null);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};
