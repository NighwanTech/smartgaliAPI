import { successResponse, errorResponse } from '../../utils/response.js';
import * as businessReviewService from './business_review.service.js';

export const createReview = async (req, res, next) => {
  try {
    const payload = { ...req.body };
    const authUserId = req.user?.id ?? req.user?.userId;
    if (authUserId && !payload.user_id && !payload.userId) {
      payload.user_id = authUserId;
    }
    const review = await businessReviewService.createReview(payload);
    return successResponse(res, 201, 'Business review saved successfully', review);
  } catch (error) {
    if (error.message && (error.message.includes('required') || error.message.includes('between 1 and 5'))) {
      return errorResponse(res, 400, error.message);
    }
    next(error);
  }
};

export const getAllReviews = async (req, res, next) => {
  try {
    const viewerUserId = req.user?.id ?? req.user?.userId ?? null;
    const reviews = await businessReviewService.getAllReviews(req.query, viewerUserId);
    return successResponse(res, 200, 'Business reviews fetched successfully', reviews);
  } catch (error) {
    next(error);
  }
};

export const getReviewsByBusiness = async (req, res, next) => {
  try {
    const viewerUserId = req.user?.id ?? req.user?.userId ?? null;
    const result = await businessReviewService.getReviewsByBusinessId(req.params.businessId, viewerUserId);
    return res.status(200).json({
      success: true,
      message: 'Business reviews fetched successfully',
      data: result.items,
      summary: result.summary,
    });
  } catch (error) {
    if (error.message && error.message.includes('required')) {
      return errorResponse(res, 400, error.message);
    }
    next(error);
  }
};

export const getReviewById = async (req, res, next) => {
  try {
    const viewerUserId = req.user?.id ?? req.user?.userId ?? null;
    const review = await businessReviewService.getReviewById(req.params.id, viewerUserId);
    if (!review) {
      return errorResponse(res, 404, 'Business review not found');
    }
    return successResponse(res, 200, 'Business review fetched successfully', review);
  } catch (error) {
    next(error);
  }
};

export const updateReview = async (req, res, next) => {
  try {
    const review = await businessReviewService.updateReview(req.params.id, req.body, req.user);
    if (!review) {
      return errorResponse(res, 404, 'Business review not found');
    }
    return successResponse(res, 200, 'Business review updated successfully', review);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

export const deleteReview = async (req, res, next) => {
  try {
    const { deletedRemarks, updated_by } = req.body || {};
    const review = await businessReviewService.softDeleteReview(
      req.params.id,
      deletedRemarks,
      updated_by,
      req.user,
    );
    if (!review) {
      return errorResponse(res, 404, 'Business review not found');
    }
    return successResponse(res, 200, 'Business review deleted successfully (soft delete)', null);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

export const replyToReview = async (req, res, next) => {
  try {
    const replyText = req.body?.replyText ?? req.body?.reply_text ?? req.body?.reply ?? '';
    const updated = await businessReviewService.replyToReview(
      req.params.id,
      replyText,
      req.user,
    );
    if (!updated) {
      return errorResponse(res, 404, 'Business review not found');
    }
    return successResponse(res, 200, 'Reply saved successfully', updated);
  } catch (error) {
    if (error.statusCode) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};
