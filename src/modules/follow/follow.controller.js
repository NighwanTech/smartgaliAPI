/**
 * Follow Controller — Phase 8
 * ─────────────────────────────────────────────────────────────────────────────
 * Routes:
 *   POST   /api/v1/users/follow         — follow a user
 *   GET    /api/v1/users/followers      — get my followers
 *   GET    /api/v1/users/following      — get users I follow
 *   DELETE /api/v1/users/unfollow/:id   — unfollow a user
 *
 * Security:
 *   - Authenticated user identity comes from req.user.id only (JWT)
 *   - Never trusts follower_id from request body
 *   - Delegates all validation to service layer
 */

import { successResponse, errorResponse } from '../../utils/response.js';
import {
  followUser,
  unfollowUser,
  getFollowers,
  getFollowing,
  discoverUsers,
  getUserPublicProfile,
  getIncomingFollowRequests,
  getSentFollowRequests as fetchSentFollowRequests,
  acceptFollowRequest,
  rejectFollowRequest,
  FollowError,
} from './follow.service.js';

/**
 * POST /api/v1/users/follow
 * Body: { userId: TARGET_USER_ID }
 */
export const follow = async (req, res, next) => {
  try {
    const followerId = req.user.id;
    const followingId = req.body?.userId;

    if (!followingId) {
      return errorResponse(res, 400, 'userId is required in request body.');
    }

    const result = await followUser(
      followerId,
      followingId,
      req.correlationId,
    );
    return successResponse(res, 201, result.message || 'Followed successfully.', result);
  } catch (error) {
    if (error instanceof FollowError) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

/**
 * GET /api/v1/users/followers?page=1&limit=20
 */
export const followers = async (req, res, next) => {
  try {
    const userId = req.query.userId ? Number(req.query.userId) : req.user.id;
    const { page, limit, query, search, q } = req.query;
    const searchTerm = query || search || q || '';

    const result = await getFollowers(userId, { page, limit, query: searchTerm, currentUserId: req.user.id });
    return successResponse(res, 200, 'Followers fetched successfully.', result);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/users/following?page=1&limit=20
 */
export const following = async (req, res, next) => {
  try {
    const userId = req.query.userId ? Number(req.query.userId) : req.user.id;
    const { page, limit, query, search, q } = req.query;
    const searchTerm = query || search || q || '';

    const result = await getFollowing(userId, { page, limit, query: searchTerm, currentUserId: req.user.id });
    return successResponse(res, 200, 'Following fetched successfully.', result);
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/v1/users/unfollow/:id
 * :id = target user ID to unfollow
 */
export const unfollow = async (req, res, next) => {
  try {
    const followerId = req.user.id;
    const followingId = req.params.id;

    if (!followingId) {
      return errorResponse(res, 400, 'Target user id is required.');
    }

    const result = await unfollowUser(
      followerId,
      followingId,
      req.correlationId,
    );
    return successResponse(res, 200, 'Unfollowed successfully.', result);
  } catch (error) {
    if (error instanceof FollowError) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

/**
 * GET /api/v1/users/discover?query=...&page=1&limit=20
 */
export const discover = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { query, search, q, page, limit, role, userRole, includeTests } = req.query;
    const searchTerm = query || search || q || '';

    const result = await discoverUsers(userId, {
      query: searchTerm,
      page,
      limit,
      role: role || userRole || '',
      includeTestUsers: includeTests === 'true' || includeTests === '1',
    });
    return successResponse(res, 200, 'Users discovered successfully.', result);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/users/profile/:id
 */
export const getProfile = async (req, res, next) => {
  try {
    const currentUserId = req.user.id;
    const targetUserId = req.params.id;
    const result = await getUserPublicProfile(currentUserId, targetUserId);
    return successResponse(res, 200, 'User profile fetched successfully.', result);
  } catch (error) {
    if (error instanceof FollowError) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

/**
 * GET /api/v1/users/follow-requests?page=1&limit=20
 */
export const getFollowRequests = async (req, res, next) => {
  try {
    const { page, limit } = req.query;
    const result = await getIncomingFollowRequests(req.user.id, { page, limit });
    return successResponse(res, 200, 'Follow requests fetched successfully.', result);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/users/follow-requests/sent?page=1&limit=20
 */
export const getSentFollowRequests = async (req, res, next) => {
  try {
    const { page, limit } = req.query;
    const result = await fetchSentFollowRequests(req.user.id, { page, limit });
    return successResponse(res, 200, 'Sent follow requests fetched successfully.', result);
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/v1/users/follow-requests/:requestId/accept
 */
export const acceptRequest = async (req, res, next) => {
  try {
    const { requestId } = req.params;
    if (!requestId) {
      return errorResponse(res, 400, 'requestId is required.');
    }
    const result = await acceptFollowRequest(requestId, req.user.id, req.correlationId);
    return successResponse(res, 200, result.message || 'Follow request accepted.', result);
  } catch (error) {
    if (error instanceof FollowError) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

/**
 * POST /api/v1/users/follow-requests/:requestId/reject
 */
export const rejectRequest = async (req, res, next) => {
  try {
    const { requestId } = req.params;
    if (!requestId) {
      return errorResponse(res, 400, 'requestId is required.');
    }
    const result = await rejectFollowRequest(requestId, req.user.id, req.correlationId);
    return successResponse(res, 200, result.message || 'Follow request rejected.', result);
  } catch (error) {
    if (error instanceof FollowError) {
      return errorResponse(res, error.statusCode, error.message);
    }
    next(error);
  }
};

// ── Legacy CRUD (kept for backward-compat with existing routes) ───────────────
// These will be deprecated and removed once admin/internal tooling migrates.
import * as followService from './follow.service.js';

export { followService };
