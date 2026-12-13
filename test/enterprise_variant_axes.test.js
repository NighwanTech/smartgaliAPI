import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveVariantAttributes,
  buildVariantAxes,
} from '../src/modules/business_product/business_product.service.js';

test('Enterprise DB Variant Attribute & Axis Extraction', async (t) => {
  await t.test('Splits legacy compound Weight/Pack Size DB rows into structured attributes', () => {
    const attrs = resolveVariantAttributes({
      name: 'Weight/Pack Size',
      value: '100g / Single Pack',
    });
    assert.deepEqual(attrs, {
      Weight: '100g',
      'Pack Size': 'Single Pack',
    });
  });

  await t.test('Handles axis names with slashes inside parentheses such as Shoe Size (UK/IND)/Color', () => {
    const attrs = resolveVariantAttributes({
      name: 'Shoe Size (UK/IND)/Color',
      value: 'UK 8 / Black',
    });
    assert.deepEqual(attrs, {
      'Shoe Size (UK/IND)': 'UK 8',
      Color: 'Black',
    });
  });

  await t.test('Preserves explicit DB variant attributes map when already stored', () => {
    const attrs = resolveVariantAttributes({
      name: 'Weight/Pack Size',
      value: '500g / Pack of 2',
      attributes: {
        Weight: '500g',
        'Pack Size': 'Pack of 2',
      },
    });
    assert.deepEqual(attrs, {
      Weight: '500g',
      'Pack Size': 'Pack of 2',
    });
  });

  await t.test('Builds ordered de-duplicated variant_axes while skipping inactive variants', () => {
    const axes = buildVariantAxes([
      { name: 'Weight/Pack Size', value: '100g / Single Pack', status: 'active' },
      { name: 'Weight/Pack Size', value: '100g / Pack of 2', status: 'active' },
      { name: 'Weight/Pack Size', value: '250g / Single Pack', status: 'active' },
      { name: 'Weight/Pack Size', value: '5kg / Mega Pack', status: 'inactive' },
    ]);

    assert.deepEqual(axes, [
      { name: 'Weight', values: ['100g', '250g'] },
      { name: 'Pack Size', values: ['Single Pack', 'Pack of 2'] },
    ]);
  });

  await t.test('Naturally sorts weight, volume & pack size units ascending (e.g. 1kg, 2kg, 5kg, 10kg)', () => {
    const axes = buildVariantAxes([
      { name: 'Weight/Pack Size', value: '100g / Pack of 3', status: 'active' },
      { name: 'Weight/Pack Size', value: '10kg / Single Pack', status: 'active' },
      { name: 'Weight/Pack Size', value: '5kg / Pack of 2', status: 'active' },
      { name: 'Weight/Pack Size', value: '2kg / Single Pack', status: 'active' },
      { name: 'Weight/Pack Size', value: '1kg / Single Pack', status: 'active' },
    ]);

    assert.deepEqual(axes, [
      { name: 'Weight', values: ['100g', '1kg', '2kg', '5kg', '10kg'] },
      { name: 'Pack Size', values: ['Single Pack', 'Pack of 2', 'Pack of 3'] },
    ]);
  });
});
