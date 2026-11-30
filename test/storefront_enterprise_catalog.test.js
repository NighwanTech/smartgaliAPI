import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import app from '../src/app.js';
import sequelize from '../src/config/db.js';
import User from '../src/modules/user/user.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import BusinessProduct from '../src/modules/business_product/business_product.model.js';
import BusinessOffer from '../src/modules/business_offer/business_offer.model.js';
import BusinessOfferDiscountGroup from '../src/modules/business_offer/business_offer_discount_group.model.js';
import BusinessOfferTarget from '../src/modules/business_offer/business_offer_target.model.js';
import * as productService from '../src/modules/business_product/business_product.service.js';

const CREATED = {
  businesses: [],
  products: [],
  offers: [],
};

let server;
let baseUrl;

const cleanup = async () => {
  if (CREATED.offers.length > 0) {
    await BusinessOfferTarget.destroy({ where: { offer_id: CREATED.offers }, force: true });
    await BusinessOfferDiscountGroup.destroy({ where: { offer_id: CREATED.offers }, force: true });
    await BusinessOffer.destroy({ where: { id: CREATED.offers }, force: true });
  }
  if (CREATED.products.length > 0) {
    await BusinessProduct.destroy({ where: { id: CREATED.products }, force: true });
  }
  if (CREATED.businesses.length > 0) {
    await BusinessProfile.destroy({ where: { id: CREATED.businesses }, force: true });
  }
};

after(async () => {
  await cleanup().catch((e) => console.error('Cleanup error:', e));
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await sequelize.close();
});

test('Enterprise public store catalog: facets, multi-field search, product_type, effective-price sort, offers & pagination', async () => {
  const user = await User.findOne({
    where: { is_deleted: false, is_active: true, status: 'active' },
    attributes: ['userId'],
  });
  assert.ok(user, 'Need an active user in DB for test');

  const biz = await BusinessProfile.create({
    userId: user.userId,
    businessName: 'Enterprise Test Kirana Mart',
    serviceCategory: 'Grocery',
    phone: '9876543210',
    city_name: 'Patna',
    locality_name: 'Khagaul',
    pincode: '801105',
    latitude: 25.5812,
    longitude: 85.0556,
    default_radius_km: 15,
    coverage_scope: 'PUBLIC',
    is_active: true,
    is_deleted: false,
    verification_status: 'verified',
  });
  CREATED.businesses.push(biz.id);

  const ts = Date.now();
  const biscuit = await BusinessProduct.create({
    business_id: biz.id,
    name: 'Butter Biscuit Pack',
    brand: 'Britannia',
    category_id: 1,
    category_name: 'Snacks',
    subcategory_id: 11,
    subcategory_name: 'Cookies',
    product_type: 'Physical',
    sku: `SKU-BISC-${ts}`,
    short_description: 'Crunchy butter cookies',
    tags: ['tea-time', 'snack'],
    attributes: { dietary: 'Veg', pack_weight: '200g' },
    unit: 'Pack',
    mrp: 999,
    selling_price: 799,
    cost_price: 450,
    track_inventory: true,
    available_quantity: 3,
    low_stock_threshold: 5,
    stock_status: 'low_stock',
    prep_time_minutes: 10,
    delivery_time_minutes: 15,
    is_featured: true,
    is_bestseller: true,
    free_delivery_above: 499,
    bulk_pricing: [{ min_qty: 3, discount_percent: 10 }],
    status: 'active',
    approval_status: 'approved',
  });
  CREATED.products.push(biscuit.id);

  const rice = await BusinessProduct.create({
    business_id: biz.id,
    name: 'Basmati Rice Bag',
    brand: 'India Gate',
    category_id: 2,
    category_name: 'Staples',
    subcategory_id: 21,
    subcategory_name: 'Rice & Grains',
    product_type: 'Physical',
    sku: `SKU-RICE-${ts}`,
    short_description: 'Aged long grain basmati',
    tags: ['biryani', 'staple'],
    attributes: { dietary: 'Veg' },
    unit: 'Bag',
    mrp: 680,
    selling_price: 680,
    cost_price: 500,
    track_inventory: true,
    available_quantity: 0,
    stock_status: 'out_of_stock',
    prep_time_minutes: 20,
    delivery_time_minutes: 30,
    free_delivery_above: 799,
    status: 'active',
    approval_status: 'approved',
  });
  CREATED.products.push(rice.id);

  const grindingService = await BusinessProduct.create({
    business_id: biz.id,
    name: 'Fresh Atta Chakki Grinding Service',
    brand: 'House Mill',
    category_id: 3,
    category_name: 'Store Services',
    product_type: 'Service',
    sku: `SKU-SRV-${ts}`,
    short_description: 'Custom wheat grinding within 2 hours',
    tags: ['chakki', 'service'],
    unit: 'Kg',
    mrp: 25,
    selling_price: 25,
    cost_price: 10,
    track_inventory: false,
    available_quantity: 999,
    stock_status: 'in_stock',
    status: 'active',
    approval_status: 'approved',
  });
  CREATED.products.push(grindingService.id);

  // Active AUTO 20% offer on Biscuit -> effective_price = 639.2 (less than Rice ₹680!)
  const offer = await BusinessOffer.create({
    business_id: biz.id,
    title: 'Festival Snack Deal',
    description: '20% off snacks',
    discount: '20% OFF',
    discount_type: 'percentage',
    discount_percent: 20,
    application_mode: 'AUTO',
    campaign_scope: 'SELECTED_PRODUCTS',
    valid_from: '2025-01-01',
    valid_to: '2029-12-31',
    is_active: true,
    is_deleted: false,
  });
  CREATED.offers.push(offer.id);

  const group = await BusinessOfferDiscountGroup.create({
    offer_id: offer.id,
    business_id: biz.id,
    group_name: 'Snack Auto Discount',
    scope_type: 'SELECTED_PRODUCTS',
    discount_type: 'percentage',
    discount_value: 20,
    priority: 1,
  });
  await BusinessOfferTarget.create({
    offer_id: offer.id,
    group_id: group.id,
    business_id: biz.id,
    target_type: 'PRODUCT',
    product_id: biscuit.id,
  });

  // 1. Backward compatible array response when include_meta omitted
  const legacyList = await productService.getPublicProductsByBusiness(biz.id);
  assert.ok(Array.isArray(legacyList));
  assert.equal(legacyList.length, 3);
  for (const item of legacyList) {
    assert.equal(item.cost_price, undefined, 'Never leak cost_price');
  }

  // 2. Enterprise catalog envelope via HTTP
  server = app.listen(0);
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const res = await fetch(
    `${baseUrl}/api/v1/business-product/public/${biz.id}?include_meta=true&product_type=products&sort=price_asc&page=1&limit=10`
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  const data = body.data;
  assert.equal(data.total, 2, 'products filter should exclude Service item');
  assert.equal(data.items[0].id, biscuit.id, 'Effective offer price (639.2) should sort before Rice (680)');
  assert.equal(Math.round(data.items[0].offer_price), 639);
  assert.equal(data.items[0].has_active_offer, true);
  assert.equal(data.items[0].dietary_type, 'veg');
  assert.equal(data.items[0].low_stock_threshold, 5);
  assert.ok(data.facets.counts.service === 1);
  assert.ok(data.facets.counts.physical === 2);
  assert.ok(data.facets.counts.in_stock === 2);
  assert.ok(data.facets.counts.on_offer === 1);
  assert.ok(data.facets.brands.some((b) => b.name === 'Britannia'));
  assert.ok(data.facets.categories.some((c) => c.name === 'Snacks'));
  assert.equal(data.store_offers.length, 1);
  assert.equal(data.store_offers[0].title, 'Festival Snack Deal');

  // 3. Service sub-tab + multi-field search by tag/SKU/brand
  const svcRes = await fetch(
    `${baseUrl}/api/v1/business-product/public/${biz.id}?include_meta=true&product_type=Service&search=chakki`
  );
  const svcBody = await svcRes.json();
  assert.equal(svcBody.data.total, 1);
  assert.equal(svcBody.data.items[0].id, grindingService.id);

  // 4. Multi-field SKU + on_offer + pagination test
  const skuRes = await fetch(
    `${baseUrl}/api/v1/business-product/public/${biz.id}?include_meta=true&search=SKU-BISC&on_offer=true&in_stock_only=true&dietary=veg&limit=1&page=1`
  );
  const skuBody = await skuRes.json();
  assert.equal(skuBody.data.items.length, 1);
  assert.equal(skuBody.data.items[0].id, biscuit.id);
  assert.equal(skuBody.data.has_more, false);
});
