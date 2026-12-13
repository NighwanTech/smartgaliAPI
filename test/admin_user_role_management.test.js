import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import env from '../src/config/env.js';
import sequelize from '../src/config/db.js';
import User from '../src/modules/user/user.model.js';
import UserProfile from '../src/modules/userProfile/userProfile.model.js';
import UserRole from '../src/modules/permission/user_role.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';

test('Enterprise Admin Users Directory, Profile Persistence & Role Management', async (t) => {
  let server = null;
  let baseUrl = '';
  const ts = Date.now();
  const suffix = String(ts).slice(-7);

  let superAdminUser = null;
  let regularAdminUser = null;
  let residentUser = null;
  let createdViaApiUserId = null;

  let superAdminToken = '';
  let regularAdminToken = '';
  let residentToken = '';

  const request = async (path, options = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = text;
    }
    return { status: res.status, text, json, headers: res.headers };
  };

  t.after(async () => {
    const ids = [
      superAdminUser?.userId,
      regularAdminUser?.userId,
      residentUser?.userId,
      createdViaApiUserId,
    ].filter(Boolean);
    try {
      if (ids.length > 0) {
        await UserRole.destroy({ where: { user_id: ids }, force: true });
        await ServiceProviderProfile.destroy({ where: { user_id: ids }, force: true });
        await BusinessProfile.destroy({ where: { userId: ids }, force: true });
        await UserProfile.destroy({ where: { user_id: ids }, force: true });
        await User.destroy({ where: { userId: ids }, force: true });
      }
    } catch (_) {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await sequelize.close().catch(() => {});
  });

  await t.test('Setup isolated Super Admin, Regular Admin & Resident test accounts', async () => {
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    superAdminUser = await User.create({
      userName: `SuperAdm_${suffix}`,
      email: `super_adm_${ts}@example.com`,
      phone: `911${suffix}`,
      userRole: 'super_admin',
      status: 'active',
      is_active: true,
      is_verified: true,
    });
    await UserProfile.create({
      user_id: superAdminUser.userId,
      fullName: `Super Admin ${suffix}`,
      isProfileComplete: true,
    });

    regularAdminUser = await User.create({
      userName: `OpsAdm_${suffix}`,
      email: `ops_adm_${ts}@example.com`,
      phone: `922${suffix}`,
      userRole: 'admin',
      status: 'active',
      is_active: true,
      is_verified: true,
    });
    await UserProfile.create({
      user_id: regularAdminUser.userId,
      fullName: `Ops Admin ${suffix}`,
      isProfileComplete: true,
    });

    residentUser = await User.create({
      userName: `ManagedUsr_${suffix}`,
      email: `managed_${ts}@example.com`,
      phone: `933${suffix}`,
      userRole: 'resident',
      status: 'active',
      is_active: true,
      is_verified: false,
    });
    await UserProfile.create({
      user_id: residentUser.userId,
      fullName: `Managed Resident ${suffix}`,
      locationName: 'Patna Sector 2',
      isProfileComplete: true,
    });

    superAdminToken = jwt.sign({ id: superAdminUser.userId, userRole: 'super_admin' }, env.jwt.secret);
    regularAdminToken = jwt.sign({ id: regularAdminUser.userId, userRole: 'admin' }, env.jwt.secret);
    residentToken = jwt.sign({ id: residentUser.userId, userRole: 'resident' }, env.jwt.secret);
  });

  await t.test('1. Non-admin users are strictly blocked (403) from directory, export & role APIs', async () => {
    const authHeaders = { Authorization: `Bearer ${residentToken}` };

    assert.equal((await request('/user/directory', { headers: authHeaders })).status, 403);
    assert.equal((await request('/user/role-catalog', { headers: authHeaders })).status, 403);
    assert.equal((await request('/user/export', { headers: authHeaders })).status, 403);
    assert.equal(
      (await request(`/user/${residentUser.userId}/app-role`, {
        method: 'PUT',
        headers: authHeaders,
        body: { role: 'service_provider' },
      })).status,
      403,
    );
  });

  await t.test('2. Admin fetches directory KPIs, searches users & saves/exports CSV and JSON', async () => {
    const authHeaders = { Authorization: `Bearer ${regularAdminToken}` };

    const dir = await request(`/user/directory?search=${suffix}&page=1&limit=10`, { headers: authHeaders });
    assert.equal(dir.status, 200);
    assert.ok(dir.json.data.summary.totalUsers >= 3);
    assert.equal(dir.json.data.items.length, 3);
    assert.ok(dir.json.data.items.some((u) => Number(u.userId) === Number(residentUser.userId) && u.locationName === 'Patna Sector 2'));

    const catalog = await request('/user/role-catalog', { headers: authHeaders });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.data.canManageAdminRoles, false);
    assert.ok(Array.isArray(catalog.json.data.appRoles));

    const csv = await request(`/user/export?format=csv&search=${suffix}`, { headers: authHeaders });
    assert.equal(csv.status, 200);
    assert.match(csv.text, /User ID,Username,Full Name/);
    assert.match(csv.text, new RegExp(`ManagedUsr_${suffix}`));
  });

  await t.test('3. Admin creates & edits/saves full user + profile data cleanly', async () => {
    const authHeaders = { Authorization: `Bearer ${regularAdminToken}` };

    const created = await request('/user', {
      method: 'POST',
      headers: authHeaders,
      body: {
        fullName: `Created Guy ${suffix}`,
        userName: `created_${suffix}`,
        email: `created_${ts}@example.com`,
        phone: `944${suffix}`,
        userRole: 'resident',
        locationName: 'Boring Road, Patna',
        bio: 'Initial resident account',
        is_verified: false,
      },
    });
    assert.equal(created.status, 201);
    createdViaApiUserId = created.json.data.userId;
    assert.equal(created.json.data.fullName, `Created Guy ${suffix}`);
    assert.equal(created.json.data.locationName, 'Boring Road, Patna');

    const updated = await request(`/user/${createdViaApiUserId}`, {
      method: 'PUT',
      headers: authHeaders,
      body: {
        fullName: `Updated Guy ${suffix}`,
        locationName: 'Kankarbagh, Patna',
        bio: 'Updated via Admin Panel',
        is_verified: true,
        status: 'active',
        is_active: true,
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.data.fullName, `Updated Guy ${suffix}`);
    assert.equal(updated.json.data.locationName, 'Kankarbagh, Patna');
    assert.equal(updated.json.data.is_verified, true);
  });

  await t.test('4. Admin changes user workspace role & enforces immediate API isolation + Super Admin protection', async () => {
    const opsHeaders = { Authorization: `Bearer ${regularAdminToken}` };
    const superHeaders = { Authorization: `Bearer ${superAdminToken}` };

    // Before role change: resident cannot access Provider profile endpoint
    assert.equal(
      (await request('/service-provider-profile/me', { headers: { Authorization: `Bearer ${residentToken}` } })).status,
      403,
    );

    // Ops Admin switches resident -> service_provider
    const toProvider = await request(`/user/${residentUser.userId}/app-role`, {
      method: 'PUT',
      headers: opsHeaders,
      body: { role: 'service_provider', reason: 'Onboarded provider via Admin Panel' },
    });
    assert.equal(toProvider.status, 200);
    assert.equal(toProvider.json.data.newRole, 'service_provider');
    assert.equal(toProvider.json.data.user.normalizedRole, 'service_provider');

    // Existing token now resolves live DB role 'service_provider' -> Provider endpoint allowed, Business blocked!
    assert.equal(
      (await request('/service-provider-profile/me', { headers: { Authorization: `Bearer ${residentToken}` } })).status,
      200,
    );
    assert.equal(
      (await request('/business-profile/me', { headers: { Authorization: `Bearer ${residentToken}` } })).status,
      403,
    );

    // Ops Admin switches same user -> shopkeeper (Business Owner)
    const toShop = await request(`/user/${residentUser.userId}/app-role`, {
      method: 'PUT',
      headers: opsHeaders,
      body: { role: 'shopkeeper', reason: 'Switched to Shopkeeper storefront' },
    });
    assert.equal(toShop.status, 200);
    assert.equal(toShop.json.data.newRole, 'shopkeeper');

    // Immediately locked out of Provider endpoint!
    assert.equal(
      (await request('/service-provider-profile/me', { headers: { Authorization: `Bearer ${residentToken}` } })).status,
      403,
    );

    // Privilege escalation guard: Ops Admin CANNOT grant admin/super_admin OR modify Super Admin
    assert.equal(
      (await request(`/user/${residentUser.userId}/app-role`, {
        method: 'PUT',
        headers: opsHeaders,
        body: { role: 'super_admin' },
      })).status,
      403,
    );
    assert.equal(
      (await request(`/user/${superAdminUser.userId}/app-role`, {
        method: 'PUT',
        headers: opsHeaders,
        body: { role: 'resident' },
      })).status,
      403,
    );

    // Self-demotion guard: Super Admin cannot change own role
    assert.equal(
      (await request(`/user/${superAdminUser.userId}/app-role`, {
        method: 'PUT',
        headers: superHeaders,
        body: { role: 'resident' },
      })).status,
      400,
    );

    // Super Admin CAN promote & demote admin roles cleanly
    const toAdmin = await request(`/user/${residentUser.userId}/app-role`, {
      method: 'PUT',
      headers: superHeaders,
      body: { role: 'admin', reason: 'Promoted by Super Admin' },
    });
    assert.equal(toAdmin.status, 200);
    assert.equal(toAdmin.json.data.newRole, 'admin');

    const backToResident = await request(`/user/${residentUser.userId}/app-role`, {
      method: 'PUT',
      headers: superHeaders,
      body: { role: 'resident', reason: 'Restored back to resident' },
    });
    assert.equal(backToResident.status, 200);
    assert.equal(backToResident.json.data.newRole, 'resident');
  });

  await t.test('5. Directory & export deduplicate legacy duplicate user_profiles rows per userId', async () => {
    const opsHeaders = { Authorization: `Bearer ${regularAdminToken}` };
    await UserProfile.create({
      user_id: residentUser.userId,
      fullName: `Duplicate Profile Alias ${suffix}`,
      locationName: 'Patliputra, Patna',
      isProfileComplete: false,
    });

    const dirRes = await request(`/user/directory?page=1&limit=50&search=${encodeURIComponent(suffix)}`, {
      headers: opsHeaders,
    });
    assert.equal(dirRes.status, 200);
    const items = dirRes.json.data.items;
    const ids = items.map((u) => Number(u.userId));
    assert.equal(ids.filter((id) => id === Number(residentUser.userId)).length, 1);
    assert.equal(new Set(ids).size, ids.length);

    const aliasSearch = await request(`/user/directory?page=1&limit=20&search=${encodeURIComponent(`Duplicate Profile Alias ${suffix}`)}`, {
      headers: opsHeaders,
    });
    assert.equal(aliasSearch.status, 200);
    assert.equal(aliasSearch.json.data.items.length, 1);
    assert.equal(Number(aliasSearch.json.data.items[0].userId), Number(residentUser.userId));

    const oldestPage = await request('/user/directory?page=1&limit=25&sortBy=oldest', {
      headers: opsHeaders,
    });
    assert.equal(oldestPage.status, 200);
    const oldestIds = oldestPage.json.data.items.map((u) => Number(u.userId));
    assert.equal(new Set(oldestIds).size, oldestIds.length, 'Real DB directory query must never emit duplicate userId rows');

    const expRes = await request(`/user/export?search=${encodeURIComponent(suffix)}`, {
      headers: opsHeaders,
    });
    assert.equal(expRes.status, 200);
    const expIds = expRes.json.data.items.map((u) => Number(u.userId));
    assert.equal(expIds.filter((id) => id === Number(residentUser.userId)).length, 1);
  });
});
