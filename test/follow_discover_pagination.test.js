import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Op } from 'sequelize';

import User from '../src/modules/user/user.model.js';
import Follow from '../src/modules/follow/follow.model.js';
import {
  discoverUsers,
  getFollowers,
  getFollowing,
} from '../src/modules/follow/follow.service.js';
import { discover, followers } from '../src/modules/follow/follow.controller.js';

function makeMockUser(id, {
  userName = `member_${id}`,
  userRole = 'resident',
  fullName = `Member ${id}`,
  locationName = 'Khagaul, Patna',
  bio = null,
} = {}) {
  return {
    userId: id,
    userName,
    userRole,
    profile: { fullName, avatarUrl: null, locationName, bio },
  };
}

describe('Follow Discover & Network Pagination Enterprise Suite', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it('returns paginated discoverUsers across pages (705 total) with hasMore, test-user exclusion, and followsYou', async () => {
    const capturedQueries = [];
    const page1Rows = Array.from({ length: 30 }, (_, i) =>
      makeMockUser(705 - i, {
        userRole: i % 3 === 0 ? 'shopkeeper' : 'resident',
      })
    );
    const page24Rows = Array.from({ length: 15 }, (_, i) => makeMockUser(15 - i));

    mock.method(User, 'findAndCountAll', async (opts) => {
      capturedQueries.push(opts);
      const offset = opts.offset || 0;
      return {
        count: 705,
        rows: offset === 0 ? page1Rows : page24Rows,
      };
    });

    mock.method(Follow, 'findAll', async (opts) => {
      if (opts.where?.follower_id === 10) {
        return [
          { following_id: 705, status: 'accepted' },
          { following_id: 704, status: 'pending' },
        ];
      }
      if (opts.where?.following_id === 10) {
        return [{ follower_id: 705 }, { follower_id: 703 }];
      }
      return [];
    });

    const p1 = await discoverUsers(10, { page: 1, limit: 30 });
    assert.equal(p1.total, 705);
    assert.equal(p1.page, 1);
    assert.equal(p1.limit, 30);
    assert.equal(p1.totalPages, 24);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.users.length, 30);

    // First user: mutual follow
    assert.equal(p1.users[0].userId, 705);
    assert.equal(p1.users[0].isFollowing, true);
    assert.equal(p1.users[0].isRequested, false);
    assert.equal(p1.users[0].followsYou, true);
    // Second user: pending request
    assert.equal(p1.users[1].isFollowing, false);
    assert.equal(p1.users[1].isRequested, true);
    assert.equal(p1.users[1].followsYou, false);
    // Third user: follows current user only
    assert.equal(p1.users[2].followsYou, true);

    // Query correctness: distinct count + subquery disabled + synthetic test exclusion
    const opts1 = capturedQueries[0];
    assert.equal(opts1.distinct, true);
    assert.equal(opts1.col, 'userId');
    assert.equal(opts1.subQuery, false);
    const andClauses = opts1.where[Op.and];
    assert.ok(Array.isArray(andClauses));
    const hasStatusFilter = andClauses.some(
      (c) => Array.isArray(c[Op.or]) && c[Op.or].some((inner) => inner.status === 'active')
    );
    const hasGuestFilter = andClauses.some(
      (c) => Array.isArray(c[Op.or]) && c[Op.or].some((inner) => inner.userRole?.[Op.ne] === 'guest')
    );
    const hasTestPrefixExclusion = andClauses.some(
      (c) => Array.isArray(c[Op.or]) && c[Op.or].some((inner) => inner.userName?.[Op.notLike] === 'TestAdmin_%')
    );
    assert.equal(hasStatusFilter, true);
    assert.equal(hasGuestFilter, true);
    assert.equal(hasTestPrefixExclusion, true);

    // Final page sets hasMore = false
    const p24 = await discoverUsers(10, { page: 24, limit: 30 });
    assert.equal(p24.page, 24);
    assert.equal(p24.hasMore, false);
    assert.equal(capturedQueries[1].offset, 23 * 30);
  });

  it('filters discoverUsers by role group, query, and optional includeTestUsers flag', async () => {
    let lastOpts = null;
    mock.method(User, 'findAndCountAll', async (opts) => {
      lastOpts = opts;
      return { count: 1, rows: [makeMockUser(55, { userRole: 'shopkeeper', fullName: 'Gupta Kirana' })] };
    });
    mock.method(Follow, 'findAll', async () => []);

    const res = await discoverUsers(10, {
      query: 'Gupta',
      role: 'shopkeeper',
      includeTestUsers: true,
      page: 1,
      limit: 30,
    });

    assert.equal(res.users.length, 1);
    assert.equal(res.users[0].userRole, 'shopkeeper');
    assert.equal(res.hasMore, false);

    const andClauses = lastOpts.where[Op.and];
    const roleClause = andClauses.find((c) => c.userRole?.[Op.in]);
    assert.deepEqual(roleClause.userRole[Op.in], ['shopkeeper', 'business', 'business_owner']);

    const searchClause = andClauses.find(
      (c) => Array.isArray(c[Op.or]) && c[Op.or].some((f) => '$profile.locationName$' in f)
    );
    assert.ok(searchClause, 'Expected query search to include $profile.locationName$');

    const hasTestExclusion = andClauses.some(
      (c) => Array.isArray(c[Op.or]) && c[Op.or].some((inner) => inner.userName?.[Op.notLike] === 'TestAdmin_%')
    );
    assert.equal(hasTestExclusion, false);
  });

  it('supports search query and hasMore metadata in getFollowers and getFollowing', async () => {
    const captured = [];
    mock.method(Follow, 'findAndCountAll', async (opts) => {
      captured.push(opts);
      const isFollowingQuery = opts.include?.[0]?.as === 'following';
      return {
        count: 45,
        rows: [
          isFollowingQuery
            ? { following: makeMockUser(88, { fullName: 'Ravi Plumber', userRole: 'service_provider' }) }
            : { follower: makeMockUser(77, { fullName: 'Ananya Verma', userRole: 'resident' }) },
        ],
      };
    });
    mock.method(Follow, 'findAll', async () => []);

    const followersRes = await getFollowers(10, { page: 1, limit: 30, query: 'Ananya', currentUserId: 10 });
    assert.equal(followersRes.total, 45);
    assert.equal(followersRes.totalPages, 2);
    assert.equal(followersRes.hasMore, true);
    assert.equal(followersRes.followers[0].followsYou, true);
    assert.equal(captured[0].distinct, true);
    assert.equal(captured[0].col, 'id');
    assert.ok(captured[0].include[0].where[Op.or]);

    const followingRes = await getFollowing(10, { page: 2, limit: 30, query: 'Ravi', currentUserId: 10 });
    assert.equal(followingRes.page, 2);
    assert.equal(followingRes.hasMore, false);
    assert.equal(followingRes.following[0].userRole, 'service_provider');
    assert.equal(captured[1].include[0].where[Op.or][1]['$following.profile.fullName$'][Op.like], '%Ravi%');
  });

  it('forwards controller query/role/page/limit parameters accurately', async () => {
    let seenOpts = null;
    mock.method(User, 'findAndCountAll', async (opts) => {
      seenOpts = opts;
      return { count: 0, rows: [] };
    });
    mock.method(Follow, 'findAll', async () => []);

    const payloads = [];
    const mockRes = {
      status(code) {
        return {
          json(body) {
            payloads.push({ code, body });
          },
        };
      },
    };

    await discover(
      { user: { id: 12 }, query: { search: 'patna', role: 'provider', page: '2', limit: '30' } },
      mockRes,
      (err) => {
        if (err) throw err;
      },
    );

    assert.equal(payloads[0].code, 200);
    assert.equal(payloads[0].body.success, true);
    assert.equal(seenOpts.offset, 30);
    const roleClause = seenOpts.where[Op.and].find((c) => c.userRole?.[Op.in]);
    assert.deepEqual(roleClause.userRole[Op.in], ['service_provider', 'provider']);

    mock.method(Follow, 'findAndCountAll', async () => ({ count: 0, rows: [] }));
    await followers(
      { user: { id: 12 }, query: { q: 'raj', page: '1', limit: '30' } },
      mockRes,
      (err) => {
        if (err) throw err;
      },
    );
    assert.equal(payloads[1].code, 200);
    assert.equal(payloads[1].body.data.hasMore, false);
  });
});
