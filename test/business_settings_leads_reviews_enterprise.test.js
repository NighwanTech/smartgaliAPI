import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';

import app from '../src/app.js';
import env from '../src/config/env.js';
import sequelize from '../src/config/db.js';
import User from '../src/modules/user/user.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import BusinessProduct from '../src/modules/business_product/business_product.model.js';
import BusinessOrder from '../src/modules/business_order/business_order.model.js';
import BusinessOrderItem from '../src/modules/business_order/business_order_item.model.js';
import BusinessLead from '../src/modules/analytics/business_lead.model.js';
import BusinessReview from '../src/modules/business_review/business_review.model.js';

const CREATED = {
  users: [],
  businesses: [],
  products: [],
  orders: [],
  leads: [],
  reviews: [],
};

let server;
let baseUrl;

const signToken = (user) =>
  jwt.sign({ id: user.userId, userRole: user.userRole }, env.jwt.secret, {
    expiresIn: '1h',
  });

after(async () => {
  try {
    if (CREATED.reviews.length > 0) {
      await BusinessReview.destroy({ where: { id: CREATED.reviews }, force: true });
    }
    if (CREATED.leads.length > 0) {
      await BusinessLead.destroy({ where: { id: CREATED.leads }, force: true });
    }
    if (CREATED.orders.length > 0) {
      await BusinessOrderItem.destroy({ where: { order_id: CREATED.orders }, force: true });
      await BusinessOrder.destroy({ where: { id: CREATED.orders }, force: true });
    }
    if (CREATED.products.length > 0) {
      await BusinessProduct.destroy({ where: { id: CREATED.products }, force: true });
    }
    if (CREATED.businesses.length > 0) {
      await BusinessProfile.destroy({ where: { id: CREATED.businesses }, force: true });
    }
    if (CREATED.users.length > 0) {
      await User.destroy({ where: { userId: CREATED.users }, force: true });
    }
  } catch (err) {
    console.error('Cleanup error:', err);
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await sequelize.close();
});

test('Enterprise Business Settings (COD / Auto-Accept / Radius), Leads Customer Resolution & Review Reply E2E', async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const custPhone = `98${String(suffix).slice(-8)}`;
  const owner = await User.create({
    userName: `BizOwner_${suffix}`,
    email: `biz_owner_${suffix}@smartgali.test`,
    phone: `91${String(suffix).slice(-8)}`,
    userRole: 'business',
    isActive: true,
    is_deleted: false,
  });
  const customer = await User.create({
    userName: `CustResident_${suffix}`,
    email: `cust_res_${suffix}@smartgali.test`,
    phone: custPhone,
    userRole: 'resident',
    isActive: true,
    is_deleted: false,
  });
  CREATED.users.push(owner.userId, customer.userId);

  const ownerToken = signToken(owner);
  const custToken = signToken(customer);

  const profile = await BusinessProfile.create({
    userId: owner.userId,
    businessName: `Kavya Boutique ${suffix}`,
    serviceCategory: 'Fashion',
    address: 'Shop 1, Gunjan, Vapi',
    city_name: 'Vapi',
    is_verified: true,
    verification_status: 'approved',
    is_open: true,
    default_radius_km: 10.0,
    is_active: true,
    is_deleted: false,
  });
  CREATED.businesses.push(profile.id);

  const product = await BusinessProduct.create({
    business_id: profile.id,
    sku: `SKU-${suffix}`,
    name: `Saree ${suffix}`,
    selling_price: 799,
    mrp: 999,
    track_inventory: true,
    available_quantity: 5,
    low_stock_threshold: 5,
    status: 'active',
    approval_status: 'approved',
    home_delivery: true,
    store_pickup: true,
    cash_on_delivery: true,
    is_active: true,
    is_deleted: false,
  });
  CREATED.products.push(product.id);

  // 1. Settings GET returns DB defaults, PUT persists auto_accept_orders, cod_enabled, radius, sound, low_stock
  const getSettingsRes = await fetch(`${baseUrl}/api/v1/business-profile/${profile.id}/settings`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const getSettingsJson = await getSettingsRes.json();
  assert.equal(getSettingsRes.status, 200);
  assert.equal(getSettingsJson.data.is_open, true);
  assert.equal(getSettingsJson.data.auto_accept_orders, false);
  assert.equal(getSettingsJson.data.cod_enabled, true);

  const putSettingsRes = await fetch(`${baseUrl}/api/v1/business-profile/${profile.id}/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify({
      auto_accept_orders: true,
      cod_enabled: false,
      delivery_radius_km: 14,
      sound_alerts: false,
      low_stock_alerts: true,
    }),
  });
  const putSettingsJson = await putSettingsRes.json();
  assert.equal(putSettingsRes.status, 200);
  assert.equal(putSettingsJson.data.auto_accept_orders, true);
  assert.equal(putSettingsJson.data.cod_enabled, false);
  assert.equal(putSettingsJson.data.default_radius_km, 14);
  assert.equal(putSettingsJson.data.sound_alerts, false);

  // 2. Customer trying COD checkout when cod_enabled=false gets 400 error
  const codOrderRes = await fetch(`${baseUrl}/api/v1/business-order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${custToken}`,
    },
    body: JSON.stringify({
      business_id: profile.id,
      customer_name: customer.userName,
      customer_phone: custPhone,
      customer_address: 'Flat 101, Gunjan, Vapi',
      delivery_type: 'home_delivery',
      payment_mode: 'cod',
      items: [{ product_id: product.id, quantity: 1 }],
    }),
  });
  const codOrderJson = await codOrderRes.json();
  assert.equal(codOrderRes.status, 400);
  assert.match(String(codOrderJson.message || ''), /Cash on Delivery.*disabled/i);

  // 3. Prepaid order with auto_accept_orders=true automatically starts in 'preparing'
  const prepaidOrderRes = await fetch(`${baseUrl}/api/v1/business-order`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${custToken}`,
    },
    body: JSON.stringify({
      business_id: profile.id,
      customer_name: customer.userName,
      customer_phone: custPhone,
      customer_address: 'Flat 101, Gunjan, Vapi',
      delivery_type: 'home_delivery',
      payment_mode: 'prepaid',
      items: [{ product_id: product.id, quantity: 1 }],
    }),
  });
  const prepaidOrderJson = await prepaidOrderRes.json();
  assert.equal(prepaidOrderRes.status, 201, JSON.stringify(prepaidOrderJson));
  CREATED.orders.push(prepaidOrderJson.data.id);
  assert.equal(prepaidOrderJson.data.status, 'preparing');
  assert.ok(
    Array.isArray(prepaidOrderJson.data.timeline) &&
      prepaidOrderJson.data.timeline.some((t) => t.status === 'accepted') &&
      prepaidOrderJson.data.timeline.some((t) => t.status === 'preparing')
  );

  // 4. Phone-only Lead resolves matching Customer User ID for 1-on-1 Owner <-> Customer chat
  const createLeadRes = await fetch(`${baseUrl}/api/v1/business-lead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      business_id: profile.id,
      customer_name: customer.userName,
      customer_phone: custPhone,
      inquiry_type: 'General Enquiry',
      message: 'Price check for bulk saree order',
    }),
  });
  const createLeadJson = await createLeadRes.json();
  assert.equal(createLeadRes.status, 201);
  CREATED.leads.push(createLeadJson.data.id);

  const listLeadsRes = await fetch(`${baseUrl}/api/v1/business-lead/business/${profile.id}`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const listLeadsJson = await listLeadsRes.json();
  assert.equal(listLeadsRes.status, 200);
  const resolvedLead = listLeadsJson.data.find((l) => l.id === createLeadJson.data.id);
  assert.ok(resolvedLead);
  assert.equal(resolvedLead.customerUserId, customer.userId);

  // 5. Business Review with aspects/highlights + Owner Reply API & non-owner guard
  const createRevRes = await fetch(`${baseUrl}/api/v1/business-review`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${custToken}`,
    },
    body: JSON.stringify({
      business_id: profile.id,
      rating: 5,
      comment: 'Genuine quality and polite behavior',
      aspects: { quality: 5, punctuality: 5, behavior: 5 },
      highlights: ['Genuine Products', 'Friendly Staff'],
    }),
  });
  const createRevJson = await createRevRes.json();
  assert.equal(createRevRes.status, 201);
  CREATED.reviews.push(createRevJson.data.id);
  assert.equal(createRevJson.data.aspects.quality, 5);
  assert.deepEqual(createRevJson.data.highlights, ['Genuine Products', 'Friendly Staff']);

  const unauthorizedReplyRes = await fetch(
    `${baseUrl}/api/v1/business-review/${createRevJson.data.id}/reply`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${custToken}`,
      },
      body: JSON.stringify({ reply: 'Fake reply' }),
    }
  );
  assert.equal(unauthorizedReplyRes.status, 403);

  const ownerReplyRes = await fetch(
    `${baseUrl}/api/v1/business-review/${createRevJson.data.id}/reply`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ reply: 'Thank you for shopping at Kavya Boutique!' }),
    }
  );
  const ownerReplyJson = await ownerReplyRes.json();
  assert.equal(ownerReplyRes.status, 200);
  assert.equal(ownerReplyJson.data.replyText, 'Thank you for shopping at Kavya Boutique!');

  // 6. Authorship flags (is_mine / isMine) differ by authenticated viewer & duplicate POST upserts cleanly
  const custViewRes = await fetch(
    `${baseUrl}/api/v1/business-review/business/${profile.id}`,
    { headers: { Authorization: `Bearer ${custToken}` } }
  );
  const custViewJson = await custViewRes.json();
  assert.equal(custViewRes.status, 200);
  assert.equal(custViewJson.data.length, 1);
  assert.equal(custViewJson.data[0].is_mine, true);
  assert.equal(custViewJson.data[0].isMine, true);

  const ownerViewRes = await fetch(
    `${baseUrl}/api/v1/business-review/business/${profile.id}`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  const ownerViewJson = await ownerViewRes.json();
  assert.equal(ownerViewRes.status, 200);
  assert.equal(ownerViewJson.data[0].is_mine, false);
  assert.equal(ownerViewJson.data[0].isMine, false);

  const duplicatePostRes = await fetch(`${baseUrl}/api/v1/business-review`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${custToken}`,
    },
    body: JSON.stringify({
      business_id: profile.id,
      rating: 4,
      comment: 'Updated in-place without duplicate row',
    }),
  });
  const duplicatePostJson = await duplicatePostRes.json();
  assert.equal(duplicatePostRes.status, 201);
  assert.equal(duplicatePostJson.data.id, createRevJson.data.id);
  assert.equal(duplicatePostJson.data.rating, 4);
  assert.equal(duplicatePostJson.data.comment, 'Updated in-place without duplicate row');
  assert.equal(duplicatePostJson.data.is_edited, true);
  assert.equal(duplicatePostJson.data.is_mine, true);

  const afterUpsertListRes = await fetch(
    `${baseUrl}/api/v1/business-review/business/${profile.id}`,
    { headers: { Authorization: `Bearer ${custToken}` } }
  );
  const afterUpsertListJson = await afterUpsertListRes.json();
  assert.equal(afterUpsertListJson.data.length, 1);
});
