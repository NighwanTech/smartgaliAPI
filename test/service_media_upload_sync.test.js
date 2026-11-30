import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import env from '../src/config/env.js';
import User from '../src/modules/user/user.model.js';
import ServiceCategory from '../src/modules/service_category/service_category.model.js';
import ServiceProviderProfile from '../src/modules/service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../src/modules/service_listing/service_listing.model.js';
import ServiceCoverageArea from '../src/modules/service_listing/service_coverage_area.model.js';
import ServiceListingMedia from '../src/modules/service_listing/service_listing_media.model.js';

// 1x1 PNG transparent pixel
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=',
  'base64',
);

test('Service Media Upload, Static CORS Serving, Metadata Preservation & Public/Provider Projection', async (t) => {
  let server = null;
  let originUrl = '';
  let baseUrl = '';
  const createdUsers = [];
  const createdProfiles = [];
  const createdCategories = [];
  const createdListings = [];
  const uploadedFilenames = [];

  let providerToken = '';
  let categoryId = null;
  let listingId = null;
  let uploadedFileName = '';

  const requestJson = async (relPath, options = {}) => {
    const res = await fetch(`${baseUrl}${relPath}`, {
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
    return { status: res.status, data };
  };

  t.after(async () => {
    for (const fname of uploadedFilenames) {
      try {
        const fp = path.resolve(env.uploadsPath, 'services', fname);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch (_) {}
    }
    try {
      if (createdListings.length > 0) {
        await ServiceListingMedia.destroy({ where: { service_listing_id: createdListings }, force: true });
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

  await t.test('Uploads service photo, serves static file with CORP header, and preserves media metadata across listing edits', async () => {
    server = app.listen(0);
    originUrl = `http://127.0.0.1:${server.address().port}`;
    baseUrl = `${originUrl}/api/v1`;

    const ts = Date.now();
    const user = await User.create({
      userName: `MediaPro_${ts}`,
      email: `mediapro_${ts}@smartgali.test`,
      phone: `94${String(ts).slice(-8)}`,
      userRole: 'service_provider',
      is_active: true,
      status: 'active',
    });
    createdUsers.push(user.userId);

    providerToken = jwt.sign({ id: user.userId, userRole: 'service_provider' }, env.jwt.secret, { expiresIn: '1h' });
    const cat = await ServiceCategory.create({
      serviceCategoryName: `MediaCat_${ts}`,
      is_active: true,
    });
    categoryId = cat.serviceCategoryId;
    createdCategories.push(categoryId);

    const meRes = await requestJson('/service-provider-profile/me', {
      headers: { Authorization: `Bearer ${providerToken}` },
    });
    assert.equal(meRes.status, 200);
    const profileId = meRes.data.data.id;
    createdProfiles.push(profileId);

    await ServiceProviderProfile.update(
      { is_verified: true, verification_status: 'verified' },
      { where: { id: profileId } },
    );

    const createRes = await requestJson('/service-listing', {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        title: `Media Slider Service ${ts}`,
        description: 'Testing portfolio media upload, static serving, and slider sync.',
        price: 699,
        duration: '60 mins',
        category_id: categoryId,
        coverage_scope: 'PUBLIC',
        coverage_areas: [
          {
            coverage_scope: 'PUBLIC',
            coverage_method: 'RADIUS',
            area_name: 'Khagaul Test Hub',
            origin_address: 'Khagaul, Patna 801105',
            origin_latitude: 25.5812,
            origin_longitude: 85.0556,
            resolved_radius_km: 15,
          },
        ],
      },
    });
    assert.equal(createRes.status, 201);
    listingId = createRes.data.data.id;
    createdListings.push(listingId);
    await ServiceListing.update({ moderation_status: 'approved', is_available: true }, { where: { id: listingId } });

    // 1. Upload portfolio photo via multipart/form-data
    const formData = new FormData();
    formData.append('photo', new Blob([TINY_PNG], { type: 'image/png' }), 'test_photo.png');
    formData.append('is_primary', 'true');

    const upRes = await fetch(`${baseUrl}/service-listing/${listingId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: formData,
    });
    const upJson = await upRes.json();
    assert.equal(upRes.status, 201, `Media upload failed: ${JSON.stringify(upJson)}`);
    const uploadedUrl = upJson.data.media_url;
    assert.ok(uploadedUrl && uploadedUrl.includes('/uploads/services/'));
    uploadedFileName = uploadedUrl.split('/').pop();
    uploadedFilenames.push(uploadedFileName);

    // 2. Verify local static file endpoint serves 200 OK with CORP header for Flutter Web
    const staticRes = await fetch(`${originUrl}/uploads/services/${uploadedFileName}`, {
      headers: { Origin: 'http://localhost:54321' },
    });
    assert.equal(staticRes.status, 200);
    assert.equal(staticRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const servedBuf = Buffer.from(await staticRes.arrayBuffer());
    assert.equal(servedBuf.length, TINY_PNG.length);

    // 3. Update listing with images[] and verify file_name / file_size / mime_type metadata preserved
    const updRes = await requestJson(`/service-listing/${listingId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${providerToken}` },
      body: {
        title: `Media Slider Service Updated ${ts}`,
        images: [uploadedUrl],
      },
    });
    assert.equal(updRes.status, 200);

    const activeMediaRows = await ServiceListingMedia.findAll({
      where: { service_listing_id: listingId, status: 'active', is_deleted: false },
    });
    assert.equal(activeMediaRows.length, 1);
    assert.equal(activeMediaRows[0].file_name, uploadedFileName);
    assert.equal(activeMediaRows[0].mime_type, 'image/png');
    assert.equal(Number(activeMediaRows[0].file_size), TINY_PNG.length);

    // 4. Verify resident-facing detail & public/nearby return the uploaded image
    const detailRes = await requestJson(`/service-listing/${listingId}`);
    assert.equal(detailRes.status, 200);
    assert.ok(Array.isArray(detailRes.data.data.images));
    assert.ok(detailRes.data.data.images.some((u) => u.includes(uploadedFileName)));
  });
});
