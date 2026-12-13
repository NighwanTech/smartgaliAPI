import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import env from '../src/config/env.js';
import sequelize from '../src/config/db.js';
import User from '../src/modules/user/user.model.js';
import UserProfile from '../src/modules/userProfile/userProfile.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';

test('Enterprise Strict Role Isolation across Resident, Service Provider, Business Owner & Admin APIs', async (t) => {
  let server = null;
  let baseUrl = '';
  const ts = Date.now();
  const suffix = String(ts).slice(-7);

  let residentUser = null;
  let providerUser = null;
  let businessUser = null;
  let businessProfile = null;
  let providerProfile = null;
  let residentToken = '';
  let providerToken = '';
  let businessToken = '';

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
    return { status: res.status, json };
  };

  t.after(async () => {
    const userIds = [residentUser?.userId, providerUser?.userId, businessUser?.userId].filter(Boolean);
    try {
      if (businessProfile) {
        await BusinessProfile.destroy({ where: { id: businessProfile.id }, force: true });
      }
      if (providerProfile) {
        await ServiceProviderProfile.destroy({ where: { id: providerProfile.id }, force: true });
      }
      if (residentUser) {
        await ServiceProviderProfile.destroy({ where: { user_id: residentUser.userId }, force: true });
        await BusinessProfile.destroy({ where: { userId: residentUser.userId }, force: true });
      }
      if (userIds.length > 0) {
        await UserProfile.destroy({ where: { user_id: userIds }, force: true });
        await User.destroy({ where: { userId: userIds }, force: true });
      }
    } catch (_) {}
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await sequelize.close();
  });

  await t.test('Setup isolated Resident, Service Provider, and Business Owner accounts', async () => {
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    residentUser = await User.create({
      userName: `IsoRes_${ts}`,
      email: `iso_res_${ts}@smartgali.test`,
      phone: `911${suffix}`,
      userRole: 'resident',
      is_active: true,
      status: 'active',
    });
    await UserProfile.create({
      user_id: residentUser.userId,
      fullName: `IsoRes_${ts}`,
      isProfileComplete: true,
    });

    providerUser = await User.create({
      userName: `IsoProv_${ts}`,
      email: `iso_prov_${ts}@smartgali.test`,
      phone: `922${suffix}`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    await UserProfile.create({
      user_id: providerUser.userId,
      fullName: `IsoProv_${ts}`,
      isProfileComplete: true,
    });
    providerProfile = await ServiceProviderProfile.create({
      user_id: providerUser.userId,
      business_name: `Iso Services ${ts}`,
      verification_status: 'notSubmitted',
      is_verified: false,
      is_online: false,
    });

    businessUser = await User.create({
      userName: `IsoBiz_${ts}`,
      email: `iso_biz_${ts}@smartgali.test`,
      phone: `933${suffix}`,
      userRole: 'shopkeeper',
      is_active: true,
      status: 'active',
    });
    await UserProfile.create({
      user_id: businessUser.userId,
      fullName: `IsoBiz_${ts}`,
      isProfileComplete: true,
    });
    businessProfile = await BusinessProfile.create({
      userId: businessUser.userId,
      businessName: `Iso Store ${ts}`,
      serviceCategory: 'Grocery',
      phone: `933${suffix}`,
      city_name: 'Patna',
      verification_status: 'pending',
    });

    residentToken = jwt.sign({ id: residentUser.userId, userRole: 'resident' }, env.jwt.secret, { expiresIn: '1h' });
    providerToken = jwt.sign({ id: providerUser.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });
    businessToken = jwt.sign({ id: businessUser.userId, userRole: 'shopkeeper' }, env.jwt.secret, { expiresIn: '1h' });
  });

  await t.test('1. Resident is blocked from ALL Provider, Business Owner, Admin & Role-Escalation APIs', async () => {
    const authHeaders = { Authorization: `Bearer ${residentToken}` };

    const provMe = await request('/service-provider-profile/me', { headers: authHeaders });
    assert.equal(provMe.status, 403);

    // Ensure hitting /me as resident did NOT silently auto-create a stub profile
    const stubCount = await ServiceProviderProfile.count({ where: { user_id: residentUser.userId } });
    assert.equal(stubCount, 0, 'Resident must not auto-create ServiceProviderProfile stub');

    const myListings = await request('/service-listing/my/listings', { headers: authHeaders });
    assert.equal(myListings.status, 403);

    const provReqs = await request('/service-booking/provider/requests', { headers: authHeaders });
    assert.equal(provReqs.status, 403);

    const provBookings = await request('/service-booking/provider/bookings', { headers: authHeaders });
    assert.equal(provBookings.status, 403);

    const bizMe = await request('/business-profile/me', { headers: authHeaders });
    assert.equal(bizMe.status, 403);

    const bizCreate = await request('/business-profile', {
      method: 'POST',
      headers: authHeaders,
      body: { business_name: 'Illegal Resident Shop', serviceCategory: 'Grocery' },
    });
    assert.equal(bizCreate.status, 403);

    const bizOrders = await request(`/business-order/business/${businessProfile.id}`, { headers: authHeaders });
    assert.equal(bizOrders.status, 403);

    const bizOffer = await request('/business-offer', {
      method: 'POST',
      headers: authHeaders,
      body: { business_id: businessProfile.id, title: 'Hijack Offer' },
    });
    assert.equal(bizOffer.status, 403);

    const adminUsers = await request('/user/status/pending-verification', { headers: authHeaders });
    assert.equal(adminUsers.status, 403);

    const escalate = await request('/user-profile/complete-setup', {
      method: 'PUT',
      headers: authHeaders,
      body: { role: 'provider', fullName: 'Hacked Role' },
    });
    assert.equal(escalate.status, 403);

    const overview = await request('/home/overview', { headers: authHeaders });
    assert.equal(overview.status, 200);
    assert.equal(overview.json.data.user_context.primaryRole, 'resident');
    assert.equal(overview.json.data.user_context.isBusinessOwner, false);
    assert.equal(overview.json.data.user_context.isServiceProvider, false);
  });

  await t.test('2. Service Provider accesses Provider APIs but is blocked from Business, Admin & Role-Switch APIs', async () => {
    const authHeaders = { Authorization: `Bearer ${providerToken}` };

    const provMe = await request('/service-provider-profile/me', { headers: authHeaders });
    assert.equal(provMe.status, 200);

    const bizMe = await request('/business-profile/me', { headers: authHeaders });
    assert.equal(bizMe.status, 403);

    const bizCreate = await request('/business-profile', {
      method: 'POST',
      headers: authHeaders,
      body: { business_name: 'Illegal Provider Shop', serviceCategory: 'Grocery' },
    });
    assert.equal(bizCreate.status, 403);

    const bizAnalytics = await request(`/business-analytics/business/${businessProfile.id}`, { headers: authHeaders });
    assert.equal(bizAnalytics.status, 403);

    const escalate = await request('/user-profile/complete-setup', {
      method: 'PUT',
      headers: authHeaders,
      body: { role: 'shopkeeper', fullName: 'Switch To Shop' },
    });
    assert.equal(escalate.status, 403);
  });

  await t.test('3. Business Owner accesses Business APIs but is blocked from Provider, Unowned #101 & Role-Switch APIs', async () => {
    const authHeaders = { Authorization: `Bearer ${businessToken}` };

    const bizMe = await request('/business-profile/me', { headers: authHeaders });
    assert.equal(bizMe.status, 200);

    const provMe = await request('/service-provider-profile/me', { headers: authHeaders });
    assert.equal(provMe.status, 403);

    const myListings = await request('/service-listing/my/listings', { headers: authHeaders });
    assert.equal(myListings.status, 403);

    const provBookings = await request('/service-booking/provider/bookings', { headers: authHeaders });
    assert.equal(provBookings.status, 403);

    // Ensure #101 order backdoor is closed for another shopkeeper
    const demoBizOrders = await request('/business-order/business/101', { headers: authHeaders });
    assert.equal(demoBizOrders.status, 403);

    const escalate = await request('/user-profile/complete-setup', {
      method: 'PUT',
      headers: authHeaders,
      body: { role: 'provider', fullName: 'Switch To Provider' },
    });
    assert.equal(escalate.status, 403);
  });
});
