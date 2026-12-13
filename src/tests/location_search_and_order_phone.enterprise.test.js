import test from 'node:test';
import assert from 'node:assert/strict';
import { Op } from 'sequelize';

import { createOrderSchema } from '../modules/business_order/business_order.validation.js';
import SocietyProfile from '../modules/society_profile/society_profile.model.js';
import { getAllProfiles } from '../modules/society_profile/society_profile.service.js';

test('createOrderSchema rejects letters, multi-numbers (>10 digits), and invalid repeats while normalizing valid +91 phone', () => {
  const basePayload = {
    business_id: 101,
    customer_name: 'Pawan Kumar',
    customer_address: 'Khagaul Road, Patna',
    items: [{ product_id: 1, quantity: 1 }],
  };

  // 1. Rejects letters/words
  const lettersRes = createOrderSchema.validate({
    ...basePayload,
    customer_phone: '98765abcde',
  });
  assert.ok(lettersRes.error);
  assert.match(lettersRes.error.message, /digits only/i);

  // 2. Rejects >10 digits / multiple concatenated numbers
  const multiRes = createOrderSchema.validate({
    ...basePayload,
    customer_phone: '9876543210, 9123456789',
  });
  assert.ok(multiRes.error);
  assert.match(multiRes.error.message, /10-digit mobile number/i);

  const elevenDigitsRes = createOrderSchema.validate({
    ...basePayload,
    customer_phone: '98765432109',
  });
  assert.ok(elevenDigitsRes.error);

  // 3. Rejects dummy repeated digits
  const repeatRes = createOrderSchema.validate({
    ...basePayload,
    customer_phone: '0000000000',
  });
  assert.ok(repeatRes.error);

  // 4. Accepts +91 10-digit and normalizes to clean 10 digits
  const validRes = createOrderSchema.validate({
    ...basePayload,
    customer_phone: '+91 9876543210',
  });
  assert.equal(validRes.error, undefined);
  assert.equal(validRes.value.customer_phone, '9876543210');
});

test('society getAllProfiles searches live DB across both society_name and address', async (t) => {
  let capturedWhere = null;
  const originalFindAndCountAll = SocietyProfile.findAndCountAll;
  SocietyProfile.findAndCountAll = async (opts) => {
    capturedWhere = opts.where;
    return {
      rows: [
        {
          id: 9001,
          society_name: 'Maurya Vihar',
          address: 'Khagaul Road, Patna',
        },
      ],
      count: 1,
    };
  };
  t.after(() => {
    SocietyProfile.findAndCountAll = originalFindAndCountAll;
  });

  const res = await getAllProfiles({ search: 'Khagaul', limit: 50 });
  assert.equal(res.total, 1);
  assert.ok(capturedWhere[Op.or]);
  assert.equal(capturedWhere[Op.or].length, 2);
  assert.deepEqual(capturedWhere[Op.or][0], { society_name: { [Op.like]: '%Khagaul%' } });
  assert.deepEqual(capturedWhere[Op.or][1], { address: { [Op.like]: '%Khagaul%' } });
});
