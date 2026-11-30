/**
 * Enterprise Follow Requests (Private Profile) & Home Feed Public Fallback Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import Follow from '../src/modules/follow/follow.model.js';
import User from '../src/modules/user/user.model.js';
import PrivacySetting from '../src/modules/profile/privacy_setting.model.js';
import Post from '../src/modules/post/post.model.js';

import {
  followUser,
  getIncomingFollowRequests,
  getSentFollowRequests,
  acceptFollowRequest,
  rejectFollowRequest,
  getUserPublicProfile,
  followServiceDeps,
  FollowError,
} from '../src/modules/follow/follow.service.js';
import { loadPublicFeedFallback } from '../src/modules/home/home.service.js';

const makeUser = (overrides = {}) => ({
  userId: 1,
  userName: 'user1',
  userRole: 'resident',
  status: 'active',
  is_deleted: false,
  is_active: true,
  profile: { fullName: 'User One', avatarUrl: null, locationName: 'Khagaul, Patna' },
  ...overrides,
});

test('followUser: private profile creates pending follow request and sends follow_request notification', async (t) => {
  const capturedNotifs = [];
  let createdPayload = null;

  t.mock.method(User, 'findOne', async (opts) => makeUser({ userId: Number(opts?.where?.userId) }));
  t.mock.method(PrivacySetting, 'findOne', async () => ({ profile_visibility: 'members_only' }));
  t.mock.method(Follow, 'create', async (payload) => {
    createdPayload = payload;
    return { id: 901, ...payload };
  });
  t.mock.method(followServiceDeps, 'createNotification', async (data) => {
    capturedNotifs.push(data);
    return null;
  });
  t.mock.method(followServiceDeps, 'sendToUser', async () => ({ sent: 1, failed: 0, skipped: 0 }));

  const result = await followUser(10, 20, 'priv-req-1');
  assert.equal(createdPayload.status, 'pending');
  assert.equal(result.status, 'pending');
  assert.equal(result.isFollowing, false);
  assert.equal(result.isRequested, true);
  assert.equal(result.requestId, 901);
  assert.equal(capturedNotifs[0].title, 'Follow Request');
  assert.equal(capturedNotifs[0].data.type, 'follow_request');
  assert.equal(capturedNotifs[0].data.requestId, 901);
});

test('getIncomingFollowRequests & getSentFollowRequests return pending requests safely', async (t) => {
  t.mock.method(Follow, 'findAndCountAll', async (opts) => {
    assert.equal(opts.where.status, 'pending');
    if (opts.where.following_id) {
      return {
        count: 1,
        rows: [{
          id: 55,
          status: 'pending',
          created_at: new Date('2026-11-30T10:00:00Z'),
          follower: makeUser({ userId: 77, userName: 'requester77' }),
        }],
      };
    }
    return {
      count: 1,
      rows: [{
        id: 56,
        status: 'pending',
        created_at: new Date('2026-11-30T10:00:00Z'),
        following: makeUser({ userId: 88, userName: 'target88' }),
      }],
    };
  });
  t.mock.method(Follow, 'findAll', async () => []);

  const incoming = await getIncomingFollowRequests(20, {});
  assert.equal(incoming.total, 1);
  assert.equal(incoming.requests[0].requestId, 55);
  assert.equal(incoming.requests[0].userId, 77);
  assert.equal(incoming.requests[0].status, 'pending');

  const sent = await getSentFollowRequests(20, {});
  assert.equal(sent.total, 1);
  assert.equal(sent.requests[0].requestId, 56);
  assert.equal(sent.requests[0].userId, 88);
  assert.equal(sent.requests[0].isRequested, true);
});

test('acceptFollowRequest accepts pending row and notifies requester', async (t) => {
  let updatedWith = null;
  let sentNotif = null;
  t.mock.method(Follow, 'findOne', async () => ({
    id: 700,
    follower_id: 11,
    following_id: 22,
    status: 'pending',
    update: async (payload) => { updatedWith = payload; },
  }));
  t.mock.method(User, 'findOne', async () => makeUser({ userId: 22, userName: 'owner22' }));
  t.mock.method(followServiceDeps, 'createNotification', async (d) => { sentNotif = d; });
  t.mock.method(followServiceDeps, 'sendToUser', async () => ({ sent: 1, failed: 0, skipped: 0 }));

  const res = await acceptFollowRequest(700, 22, 'accept-1');
  assert.equal(updatedWith.status, 'accepted');
  assert.equal(res.status, 'accepted');
  assert.equal(res.followerId, 11);
  assert.equal(sentNotif.title, 'Follow Request Accepted');
});

test('rejectFollowRequest destroys pending row and throws 404 when missing', async (t) => {
  let destroyed = false;
  t.mock.method(Follow, 'findOne', async () => ({
    id: 701,
    follower_id: 11,
    following_id: 22,
    status: 'pending',
    destroy: async () => { destroyed = true; },
  }));

  const res = await rejectFollowRequest(701, 22, 'reject-1');
  assert.equal(destroyed, true);
  assert.equal(res.rejected, true);

  t.mock.method(Follow, 'findOne', async () => null);
  await assert.rejects(
    () => rejectFollowRequest(999, 22, 'reject-2'),
    (err) => err instanceof FollowError && err.statusCode === 404
  );
});

test('getUserPublicProfile exposes isFollowing=false and isRequested=true for pending request', async (t) => {
  t.mock.method(User, 'findOne', async () => makeUser({ userId: 20, created_at: new Date() }));
  t.mock.method(Follow, 'count', async () => 3);
  t.mock.method(Follow, 'findOne', async () => ({ id: 88, status: 'pending' }));
  t.mock.method(PrivacySetting, 'findOne', async () => ({ profile_visibility: 'members_only' }));

  const prof = await getUserPublicProfile(10, 20);
  assert.equal(prof.isPrivate, true);
  assert.equal(prof.isFollowing, false);
  assert.equal(prof.isRequested, true);
  assert.equal(prof.pendingRequestId, 88);
});

test('loadPublicFeedFallback prioritizes local public posts and tops up globally', async (t) => {
  let callCount = 0;
  t.mock.method(Post, 'findAll', async () => {
    callCount += 1;
    if (callCount === 1) {
      return [{
        id: 101,
        content: 'Khagaul street light fixed',
        type: 'text',
        visibility: 'public',
        media_url: null,
        location_name: 'Khagaul, Patna',
        likes_count: 2,
        comments_count: 1,
        shares_count: 0,
        created_at: new Date('2026-11-30T08:00:00Z'),
        author: makeUser({ userId: 5 }),
        community: null,
      }];
    }
    return [
      {
        id: 102,
        content: 'Citywide vaccination drive',
        type: 'text',
        visibility: 'public',
        media_url: null,
        location_name: 'Patna',
        likes_count: 5,
        comments_count: 2,
        shares_count: 1,
        created_at: new Date('2026-11-30T07:00:00Z'),
        author: makeUser({ userId: 6 }),
        community: null,
      },
      {
        id: 103,
        content: 'Weekend park cleanup',
        type: 'text',
        visibility: 'public',
        media_url: null,
        location_name: 'Boring Road, Patna',
        likes_count: 3,
        comments_count: 0,
        shares_count: 0,
        created_at: new Date('2026-11-30T06:00:00Z'),
        author: makeUser({ userId: 7 }),
        community: null,
      },
    ];
  });

  const posts = await loadPublicFeedFallback({ locality_name: 'Khagaul', city_name: 'Patna' }, 3);
  assert.equal(posts.length, 3);
  assert.deepEqual(posts.map((p) => p.id), [101, 102, 103]);
});
