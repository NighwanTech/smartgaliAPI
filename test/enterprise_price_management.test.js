import test from 'node:test';
import assert from 'node:assert/strict';
import sequelize from '../src/config/db.js';
import BusinessProduct from '../src/modules/business_product/business_product.model.js';
import ProductInventoryMovement from '../src/modules/business_product/product_inventory_movement.model.js';
import * as productService from '../src/modules/business_product/business_product.service.js';

test('Enterprise Rate/Price Management, Variant Pricing, Bulk Slabs & Video Sync', async () => {
  let businessId = null;
  let productId = null;

  try {
    const [bizRows] = await sequelize.query(
      "INSERT INTO business_profiles (business_name, serviceCategory, phone, city_name, coverage_scope, default_radius_km, is_verified, is_featured, is_open, legal_entity_type, gst_exempt, sells_branded_goods, verification_status, terms_accepted, is_active, is_deleted, created_at, updatedAt) VALUES ('Price Test Mart', 'Grocery', '9998887776', 'Patna', 'PUBLIC', 10, 1, 0, 1, 'Proprietorship', 1, 0, 'verified', 1, 1, 0, NOW(), NOW())"
    );
    businessId = typeof bizRows === 'number' ? bizRows : bizRows.insertId;

    // 1. Create product with YouTube video + 4 distinct variant rates + bulk pricing + floor rate
    const created = await productService.createProduct({
      business_id: businessId,
      name: 'Enterprise Honey Cake',
      category_name: 'Grocery',
      sku: `SKU-CAKE-${Date.now()}`,
      primary_image: 'https://api.smartgali.com/uploads/business_products/cake1.png',
      images: ['https://api.smartgali.com/uploads/business_products/cake2.png'],
      video_url: 'https://www.youtube.com/watch?v=nUl1NSye-a0',
      mrp: 30,
      selling_price: 25,
      cost_price: 18,
      min_selling_price: 20,
      gst_slab: 18,
      tax_inclusive: true,
      available_quantity: 40,
      has_variants: true,
      variants: [
        { id: 'v1', name: 'Pack Size', value: '100g Single', sku: `CAKE-V1-${Date.now()}`, mrp: 30, selling_price: 25, cost_price: 18, stock: 10 },
        { id: 'v2', name: 'Pack Size', value: '200g Double', sku: `CAKE-V2-${Date.now()}`, mrp: 55, selling_price: 45, cost_price: 32, stock: 10 },
        { id: 'v3', name: 'Pack Size', value: '500g Party', sku: `CAKE-V3-${Date.now()}`, mrp: 120, selling_price: 95, cost_price: 68, stock: 10 },
      ],
      bulk_pricing: [
        { min_qty: 10, discount_percent: 15 },
        { min_qty: 5, fixed_price: 22 },
      ],
    }, null, true);

    productId = Number(created.id);
    assert.equal(Number(created.discount_value), 16.67);
    assert.equal(created.bulk_pricing[0].min_qty, 5);
    assert.equal(created.bulk_pricing[1].min_qty, 10);
    assert.equal(created.variants.length, 3);
    assert.equal(created.variants[1].selling_price, 45);
    assert.equal(created.variants[2].selling_price, 95);

    // 2. Guardrail: reject selling_price below min_selling_price
    await assert.rejects(
      () => productService.updateProductPricing(productId, { selling_price: 15, mrp: 30 }),
      /Minimum Selling Price/i
    );

    // 3. Guardrail: reject variant selling_price > variant mrp
    await assert.rejects(
      () => productService.updateProductPricing(productId, {
        variants: [{ id: 'v1', mrp: 30, selling_price: 35 }],
      }),
      /cannot exceed MRP/i
    );

    // 4. Atomic enterprise pricing update (base + variants + bulk slabs)
    const updated = await productService.updateProductPricing(productId, {
      mrp: 40,
      selling_price: 30,
      cost_price: 20,
      min_selling_price: 22,
      bulk_pricing: [
        { min_qty: 5, fixed_price: 27 },
        { min_qty: 10, fixed_price: 24 },
      ],
      variants: [
        { id: 'v1', mrp: 40, selling_price: 30, stock: 12 },
        { id: 'v2', mrp: 70, selling_price: 58, stock: 8 },
        { id: 'v3', mrp: 150, selling_price: 125, stock: 5 },
      ],
    });

    assert.equal(Number(updated.selling_price), 30);
    assert.equal(Number(updated.mrp), 40);
    assert.equal(Number(updated.discount_value), 25);
    assert.equal(Number(updated.profit_margin), 33.33);
    assert.equal(updated.variants[0].selling_price, 30);
    assert.equal(updated.variants[1].selling_price, 58);
    assert.equal(updated.variants[2].selling_price, 125);
    assert.equal(updated.bulk_pricing.length, 2);

    // 5. Public storefront product detail carries video_url, distinct variants (without cost_price), and price range
    const pub = await productService.getPublicProductById(productId);
    assert.ok(pub, 'Public product should be returned for verified business');
    assert.equal(pub.video_url, 'https://www.youtube.com/watch?v=nUl1NSye-a0');
    assert.equal(pub.cost_price, undefined);
    assert.equal(pub.variants[0].cost_price, undefined);
    assert.equal(pub.min_variant_price, 30);
    assert.equal(pub.max_variant_price, 125);
    assert.equal(pub.has_variable_variant_pricing, true);
    assert.equal(pub.bulk_pricing.length, 2);

    // 6. Bulk percentage adjustment updates base + variants safely
    const bulkRes = await productService.bulkUpdateStatus([productId], 'adjust_price', {
      percent_adjustment: 10,
      sync_variants: false,
    }, null, true);
    assert.equal(bulkRes.updated, 1);
    const afterBulk = await productService.getProductById(productId);
    assert.equal(Number(afterBulk.selling_price), 33); // 30 * 1.10
    assert.equal(afterBulk.variants[1].selling_price, 63.8); // 58 * 1.10
  } finally {
    if (productId) {
      await ProductInventoryMovement.destroy({ where: { product_id: productId } }).catch(() => {});
      await BusinessProduct.destroy({ where: { id: productId }, force: true }).catch(() => {});
    }
    if (businessId) {
      await sequelize.query('DELETE FROM business_profiles WHERE id = ?', { replacements: [businessId] }).catch(() => {});
    }
    await sequelize.close();
  }
});
