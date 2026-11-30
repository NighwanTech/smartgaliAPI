/**
 * Follow Routes — Phase 8
 * ─────────────────────────────────────────────────────────────────────────────
 * All routes require JWT authentication.
 * Rate-limited via existing distributed Redis rate limiter.
 *
 * Mounted at /api/v1/users by routes/index.js
 *
 * PRD-required endpoints:
 *   POST   /follow              — follow a user
 *   GET    /followers           — my followers
 *   GET    /following           — users I follow
 *   DELETE /unfollow/:id        — unfollow a user
 */

import express from 'express';
import { authenticate } from '../../middleware/auth.middleware.js';
import { followLimiter } from '../../middleware/rateLimit.middleware.js';
import {
  follow,
  followers,
  following,
  unfollow,
  discover,
  getProfile,
  getFollowRequests,
  getSentFollowRequests,
  acceptRequest,
  rejectRequest,
} from './follow.controller.js';

const router = express.Router();

// All follow routes require authentication
router.use(authenticate);

/**
 * @swagger
 * /api/v1/users/follow:
 *   post:
 *     summary: Follow a user
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - userId
 *             properties:
 *               userId:
 *                 type: integer
 *                 description: The ID of the user to follow
 *                 example: 42
 *     responses:
 *       201:
 *         description: Followed successfully
 *       400:
 *         description: Invalid input or self-follow attempt
 *       404:
 *         description: Target user not found
 *       409:
 *         description: Already following this user
 *       429:
 *         description: Rate limit exceeded
 */
router.post('/follow', followLimiter, follow);

/**
 * @swagger
 * /api/v1/users/followers:
 *   get:
 *     summary: Get my followers
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 50
 *     responses:
 *       200:
 *         description: Paginated list of followers
 */
router.get('/followers', followers);

/**
 * @swagger
 * /api/v1/users/following:
 *   get:
 *     summary: Get users I follow
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 50
 *     responses:
 *       200:
 *         description: Paginated list of users being followed
 */
router.get('/following', following);

/**
 * @swagger
 * /api/v1/users/follow-requests:
 *   get:
 *     summary: Get incoming pending follow requests
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.get('/follow-requests', getFollowRequests);

/**
 * @swagger
 * /api/v1/users/follow-requests/sent:
 *   get:
 *     summary: Get outgoing pending follow requests
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.get('/follow-requests/sent', getSentFollowRequests);

/**
 * @swagger
 * /api/v1/users/follow-requests/{requestId}/accept:
 *   post:
 *     summary: Accept an incoming follow request
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.post('/follow-requests/:requestId/accept', followLimiter, acceptRequest);

/**
 * @swagger
 * /api/v1/users/follow-requests/{requestId}/reject:
 *   post:
 *     summary: Reject an incoming follow request
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.post('/follow-requests/:requestId/reject', followLimiter, rejectRequest);

/**
 * @swagger
 * /api/v1/users/discover:
 *   get:
 *     summary: Discover and search users
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.get('/discover', discover);

/**
 * @swagger
 * /api/v1/users/profile/{id}:
 *   get:
 *     summary: Get public user profile with stats and follow status
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 */
router.get('/profile/:id', getProfile);

/**
 * @swagger
 * /api/v1/users/unfollow/{id}:
 *   delete:
 *     summary: Unfollow a user
 *     tags: [Follow]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *         description: The ID of the user to unfollow
 *     responses:
 *       200:
 *         description: Unfollowed successfully (idempotent)
 *       400:
 *         description: Invalid user id
 *       429:
 *         description: Rate limit exceeded
 */
router.delete('/unfollow/:id', followLimiter, unfollow);

export default router;
