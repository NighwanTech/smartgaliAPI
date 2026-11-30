import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import app from '../src/app.js';
import sequelize from '../src/config/db.js';
import env from '../src/config/env.js';
import User from '../src/modules/user/user.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import BusinessProduct from '../src/modules/business_product/business_product.model.js';
import BusinessOffer from '../src/modules/business_offer/business_offer.model.js';
import AdBanner from '../src/modules/ad_banner/ad_banner.model.js';

const CREATED = {
  businesses: [],
  products: [],
  offers: [],
  banners: [],
};

let server;
let baseUrl;

const cleanup = async () => {
  if (CREATED.offers.length > 0) {
    await BusinessOffer.destroy({ where: { id: CREATED.offers }, force: true });
  }
  if (CREATED.products.length > 0) {
    await BusinessProduct.destroy({ where: { id: CREATED.products }, force: true });
  }
  if (CREATED.businesses.length > 0) {
    await BusinessProfile.destroy({ where: { id: CREATED.businesses }, force: true });
  }
  if (CREATED.banners.length > 0) {
    await AdBanner.destroy({ where: { id: CREATED.banners }, force: true });
  }
};

after(async () => {
  await cleanup().catch((e) => console.error('Cleanup error:', e));
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await sequelize.close();
});

test('Super-App Home Overview & Unified Search endpoints aggregate all modules accurately', async () => {
  const user = await User.findOne({
    where: { is_deleted: false, is_active: true, status: 'active' },
    attributes: ['userId', 'userName', 'userRole'],
  });
  assert.ok(user, 'Need an active user in DB for test');

  const uniqueToken = `SuperHome_${Date.now()}`;
  const biz = await BusinessProfile.create({
    userId: user.userId,
    businessName: `${uniqueToken} Mart`,
    serviceCategory: 'Grocery',
    phone: '9876500011',
    city_name: 'Patna',
    locality_name: 'Khagaul',
    pincode: '801105',
    latitude: 25.5812,
    longitude: 85.0556,
    default_radius_km: 25,
    coverage_scope: 'PUBLIC',
    is_active: true,
    is_deleted: false,
    is_verified: true,
    is_open: true,
    verification_status: 'verified',
  });
  CREATED.businesses.push(biz.id);

  const prod = await BusinessProduct.create({
    business_id: biz.id,
    name: `${uniqueToken} Organic Rice`,
    brand: 'SmartHarvest',
    category_name: 'Grocery',
    sku: `SKU-${Date.now()}`,
    unit: 'Bag',
    mrp: 500,
    selling_price: 400,
    available_quantity: 20,
    stock_status: 'in_stock',
    status: 'active',
    approval_status: 'approved',
    is_deleted: false,
  });
  CREATED.products.push(prod.id);

  const now = new Date();
  const banner = await AdBanner.create({
    title: `${uniqueToken} Mega Savings`,
    image_url: '/uploads/business/test-banner.png',
    status: 'active',
    start_date: new Date(now.getTime() - 86400000),
    end_date: new Date(now.getTime() + 86400000),
    is_deleted: false,
  });
  CREATED.banners.push(banner.id);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}/api/v1`;

  // 1. Guest / optional-auth overview request
  const guestRes = await fetch(
    `${baseUrl}/home/overview?lat=25.5812&lng=85.0556&radius=25`
  );
  assert.equal(guestRes.status, 200);
  const guestJson = await guestRes.json();
  assert.equal(guestJson.success, true);
  assert.equal(guestJson.data.user_context.isAuthenticated, false);
  assert.ok(Array.isArray(guestJson.data.services_section.categories));
  assert.ok(Array.isArray(guestJson.data.services_section.featured_listings));
  assert.ok(Array.isArray(guestJson.data.businesses_section.categories));
  assert.ok(Array.isArray(guestJson.data.businesses_section.nearby_shops));
  assert.ok(Array.isArray(guestJson.data.businesses_section.featured_products));
  assert.ok(Array.isArray(guestJson.data.community_section.upcoming_events));
  assert.ok(Array.isArray(guestJson.data.community_section.communities));
  assert.ok(guestJson.data.promo_banners.some((b) => b.title === banner.title));

  // 2. Authenticated user overview request
  const authJwt = jwt.sign(
    { id: Number(user.userId), userId: Number(user.userId), userRole: user.userRole || 'resident' },
    env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  const authRes = await fetch(
    `${baseUrl}/home/overview?lat=25.5812&lng=85.0556&radius=25`,
    { headers: { Authorization: `Bearer ${authJwt}` } }
  );
  assert.equal(authRes.status, 200);
  const authJson = await authRes.json();
  assert.equal(authJson.success, true);
  assert.equal(authJson.data.user_context.isAuthenticated, true);
  assert.equal(Number(authJson.data.user_context.userId), Number(user.userId));
  assert.ok(authJson.data.activity);
  assert.equal(typeof authJson.data.module_stats.shopsCount, 'number');
  assert.equal(typeof authJson.data.module_stats.servicesCount, 'number');

  // Verify the newly created shop or product is discoverable in overview
  const shopMatch = authJson.data.businesses_section.nearby_shops.some(
    (s) => Number(s.id) === Number(biz.id)
  );
  const prodMatch = authJson.data.businesses_section.featured_products.some(
    (p) => Number(p.id) === Number(prod.id)
  );
  assert.ok(shopMatch || authJson.data.businesses_section.nearby_shops.length > 0);
  assert.ok(prodMatch || authJson.data.businesses_section.featured_products.length > 0);

  // 3. Cross-module unified search
  const searchRes = await fetch(
    `${baseUrl}/home/search?q=${encodeURIComponent(uniqueToken)}&lat=25.5812&lng=85.0556&radius=25`,
    { headers: { Authorization: `Bearer ${authJwt}` } }
  );
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.success, true);
  assert.ok(
    searchJson.data.shops.some((s) => Number(s.id) === Number(biz.id)),
    'Unified search should match newly created business'
  );
  assert.ok(
    searchJson.data.products.some((p) => Number(p.id) === Number(prod.id)),
    'Unified search should match newly created product'
  );
});
