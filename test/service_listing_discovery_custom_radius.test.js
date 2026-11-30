import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import env from '../src/config/env.js';
import User from '../src/modules/user/user.model.js';
import ServiceCategory from '../src/modules/service_category/service_category.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../src/modules/service_listing/service_listing.model.js';
import ServiceCoverageArea from '../src/modules/service_listing/service_coverage_area.model.js';
import { ServiceRadiusOption } from '../src/modules/service_config/service_config.models.js';

test('Service Listing Discovery Multi-Filter Parity, Custom Radius & Zero Hardcoded Defaults', async (t) => {
  let server = null;
  let baseUrl = '';
  const createdUsers = [];
  const createdProfiles = [];
  const createdCategories = [];
  const createdListings = [];

  let providerUser = null;
  let freshProviderUser = null;
  let providerToken = '';
  let freshProviderToken = '';
  let categoryId = null;
  let customListingId = null;

  const request = async (path, options = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      body: options.body ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body)) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = text;
    }
    return { status: res.status, ok: res.ok, data };
  };

  t.after(async () => {
    try {
      if (createdListings.length > 0) {
        await ServiceCoverageArea.destroy({ where: { service_id: createdListings }, force: true });
        await ServiceListing.destroy({ where: { id: createdListings }, force: true });
      }
      if (createdProfiles.length > 0) {
        await ServiceProviderProfile.destroy({ where: { id: createdProfiles }, force: true });
      }
      if (createdCategories.length > 0) {
        await ServiceCategory.destroy({ where: { serviceCategoryId: createdCategories }, force: true });
      }
      if (createdUsers.length > 0) {
        await User.destroy({ where: { userId: createdUsers }, force: true });
      }
    } catch (_) {}

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('Phase 0: Bootstrap test users & category', async () => {
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    const ts = Date.now();
    providerUser = await User.create({
      userName: `CoveragePro_${ts}`,
      email: `cov_pro_${ts}@smartgali.test`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    createdUsers.push(providerUser.userId);

    freshProviderUser = await User.create({
      userName: `FreshPro_${ts}`,
      email: `fresh_pro_${ts}@smartgali.test`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    createdUsers.push(freshProviderUser.userId);

    providerToken = jwt.sign({ id: providerUser.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });
    freshProviderToken = jwt.sign({ id: freshProviderUser.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });

    const cat = await ServiceCategory.create({
      serviceCategoryName: `CoverageTestCat_${ts}`,
      is_active: true,
    });
    categoryId = cat.serviceCategoryId;
    createdCategories.push(categoryId);

    const meRes = await request('/service-provider-profile/me', {
      headers: { Authorization: `Bearer ${providerToken}` },
    });
    assert.equal(meRes.status, 200);
    const profileId = meRes.data.data.id;
    createdProfiles.push(profileId);

    await ServiceProviderProfile.update(
      { is_verified: true, verification_status: 'verified' },
      { where: { id: profileId } },
    );
  });

  await t.test('1. Fresh provider profile starts neutral with zero hardcoded Patna/Kankarbagh defaults', async () => {
    const freshRes = await request('/service-provider-profile/me', {
      headers: { Authorization: `Bearer ${freshProviderToken}` },
    });
    assert.equal(freshRes.status, 200);
    if (freshRes.data?.data?.id) {
      createdProfiles.push(freshRes.data.data.id);
    }

    const sa = freshRes.data.data.service_area;
    assert.ok(sa && typeof sa === 'object');
    assert.equal(sa.city, '');
    assert.deepEqual(sa.localities, []);
    assert.deepEqual(sa.pincodes, []);
    assert.equal(sa.centerLatitude, null);
    assert.equal(sa.centerLongitude, null);
  });

  await t.test('2. Custom radius creation (12.5 km) persists exact custom radius, while forged radius_km with master radius_option_id is ignored', async () => {
    const masterRadius = await ServiceRadiusOption.findOne({ where: { is_active: true, is_deleted: false } });
    assert.ok(masterRadius, 'At least one active ServiceRadiusOption must exist');
    const masterKm = Number(masterRadius.radius_km);

    const createRes = await request('/service-listing', {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        title: `Khagaul Custom Radius Test ${Date.now()}`,
        description: 'Testing custom radius persistence and multi-filter RADIUS discovery.',
        price: 599,
        duration: '60 mins',
        category_id: categoryId,
        coverage_scope: 'PUBLIC',
        coverage_areas: [
          {
            coverage_scope: 'PUBLIC',
            coverage_method: 'RADIUS',
            area_name: 'Khagaul Custom Hub',
            origin_address: 'Khagaul Station Road, 801105',
            origin_latitude: 25.581165,
            origin_longitude: 85.055566,
            resolved_radius_km: 12.5,
          },
          {
            coverage_scope: 'PUBLIC',
            coverage_method: 'RADIUS',
            area_name: 'Bengaluru Indiranagar Hub',
            origin_address: '100 Feet Road, Indiranagar, Bengaluru',
            origin_latitude: 12.9784,
            origin_longitude: 77.6408,
            radius_option_id: masterRadius.id,
            resolved_radius_km: 99,
            radius_km: 99,
          },
        ],
      },
    });

    assert.equal(createRes.status, 201, `Create failed: ${JSON.stringify(createRes.data)}`);
    customListingId = createRes.data.data.id;
    createdListings.push(customListingId);

    const rows = await ServiceCoverageArea.findAll({
      where: { service_id: customListingId, is_deleted: false },
      order: [['display_order', 'ASC'], ['id', 'ASC']],
    });
    assert.equal(rows.length, 2);

    assert.equal(rows[0].radius_option_id, null);
    assert.equal(Number(rows[0].resolved_radius_km), 12.5);

    assert.equal(rows[1].radius_option_id, masterRadius.id);
    assert.equal(Number(rows[1].resolved_radius_km), masterKm);
    assert.notEqual(Number(rows[1].resolved_radius_km), 99);
  });

  await t.test('3. Multi-filter Khagaul query matches RADIUS zone even when provider pincodes/master IDs do not match, and omits private origin coords', async () => {
    // Configure provider fallback service_area WITHOUT Khagaul/801105 so match relies strictly on active RADIUS coverage zone
    const saRes = await request('/service-provider-profile/me/service-area', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        city: 'Patna',
        localities: ['Kankarbagh'],
        pincodes: ['800020'],
        radiusKm: 10,
      },
    });
    assert.equal(saRes.status, 200);

    // Activate/verify listing visibility cleanly if pending
    await ServiceListing.update({ is_available: true, moderation_status: 'approved' }, { where: { id: customListingId } });

    const discRes = await request(
      '/service-listing?lat=25.5812&lng=85.0557&locality=Khagaul&city=Patna&pincode=801105&city_id=999999&locality_id=999999&pincode_id=999999&limit=100',
    );
    assert.equal(discRes.status, 200);
    const items = Array.isArray(discRes.data?.data) ? discRes.data.data : [];
    const matched = items.find((item) => item.id === customListingId);

    assert.ok(matched, 'RADIUS listing centered in Khagaul must match combined lat/lng/locality/pincode/masterId query');
    assert.ok(typeof matched.distance_km === 'number' && matched.distance_km <= 0.1, `Expected near-zero distance_km, got ${matched.distance_km}`);
    assert.ok(Array.isArray(matched.coverage_areas) && matched.coverage_areas.length === 2);
    assert.equal(matched.coverage_areas[0].radius_km, 12.5);

    for (const area of matched.coverage_areas || []) {
      assert.equal(area.origin_latitude, undefined, 'Public projection must strip origin_latitude');
      assert.equal(area.origin_longitude, undefined, 'Public projection must strip origin_longitude');
    }

    // Distant city outside 12.5km Khagaul / master Bengaluru hubs must NOT match
    const distantRes = await request(
      '/service-listing?lat=28.6139&lng=77.2090&locality=Connaught%20Place&city=New%20Delhi&pincode=110001&limit=100',
    );
    assert.equal(distantRes.status, 200);
    const distantItems = Array.isArray(distantRes.data?.data) ? distantRes.data.data : [];
    assert.equal(
      distantItems.some((item) => item.id === customListingId),
      false,
      'Out-of-radius query (New Delhi) must NOT match Khagaul/Bengaluru RADIUS listing',
    );
  });

  await t.test('4. Business-parity pagination (default 50) & Khagaul Location Master centroid surfaces above >20 legacy fallback listings', async () => {
    // Update provider service_area near customer GPS and create 22 legacy-fallback listings (no explicit coverage areas)
    // plus 1 explicit Khagaul Location Master centroid listing (0.96 km away)
    await request('/service-provider-profile/me/service-area', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        city: 'Patna',
        localities: ['Khagaul'],
        pincodes: ['801105'],
        radiusKm: 20,
        centerLatitude: 25.581208,
        centerLongitude: 85.055665,
      },
    });

    for (let i = 0; i < 22; i++) {
      const legacy = await ServiceListing.create({
        provider_id: createdProfiles[0],
        category_id: categoryId,
        title: `Legacy Fallback Service ${i} ${Date.now()}`,
        price: 399,
        duration: '60 mins',
        coverage_scope: 'PUBLIC',
        moderation_status: 'approved',
        is_available: true,
        is_active: true,
      });
      createdListings.push(legacy.id);
    }

    const explicitKhagaul = await request('/service-listing', {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        title: `Khagaul Master Parity Service ${Date.now()}`,
        price: 999,
        duration: '90 mins',
        category_id: categoryId,
        coverage_scope: 'PUBLIC',
        coverage_areas: [
          {
            coverage_scope: 'PUBLIC',
            coverage_method: 'RADIUS',
            area_name: 'Khagaul, Patna - 801105',
            origin_address: 'Khagaul, Patna - 801105',
            origin_latitude: 25.5786,
            origin_longitude: 85.0464,
            resolved_radius_km: 50,
          },
        ],
      },
    });
    assert.equal(explicitKhagaul.status, 201);
    const khagaulId = explicitKhagaul.data.data.id;
    createdListings.push(khagaulId);
    await ServiceListing.update({ is_available: true, moderation_status: 'approved' }, { where: { id: khagaulId } });

    // Query WITHOUT explicit limit at browser GPS in Khagaul -> default limit must be 50 and include khagaulId before legacy fallbacks!
    const defaultRes = await request(
      `/service-listing?lat=25.581165&lng=85.055566&locality=Khagaul&city=Patna&category_id=${categoryId}`,
    );
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.data?.pagination?.limit, 50, 'Default discovery limit must match Business parity (50)');
    const defaultItems = Array.isArray(defaultRes.data?.data) ? defaultRes.data.data : [];
    assert.equal(defaultItems.length, 24, 'All 22 legacy + 2 explicit category listings should be returned within default 50 limit');
    const khagaulIdx = defaultItems.findIndex((item) => item.id === khagaulId);
    const firstLegacyIdx = defaultItems.findIndex((item) => item.matched_by === 'PROVIDER_FALLBACK');
    assert.ok(khagaulIdx >= 0, 'Khagaul Location Master centroid listing must appear in GPS Khagaul query');
    assert.equal(defaultItems[khagaulIdx].matched_by, 'RADIUS');
    assert.ok(firstLegacyIdx > khagaulIdx, `Explicit Khagaul RADIUS (${khagaulIdx}) must rank ahead of legacy fallback (${firstLegacyIdx})`);
  });
});
