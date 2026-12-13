import Joi from 'joi';

const orderItemSchema = Joi.object({
  product_id: Joi.number().integer().positive().required(),
  variant_id: Joi.string().trim().max(100).allow('', null).optional(),
  quantity: Joi.number().integer().min(1).max(999).required(),
});

const locationAndPromoFields = {
  delivery_type: Joi.string().valid('home_delivery', 'store_pickup').default('home_delivery'),
  payment_mode: Joi.string().valid('cod', 'prepaid', 'upi', 'card', 'COD', 'Online Prepaid', 'UPI').default('cod'),
  promo_code: Joi.string().trim().max(50).allow('', null).optional(),
  latitude: Joi.number().min(-90).max(90).allow(null).optional(),
  longitude: Joi.number().min(-180).max(180).allow(null).optional(),
  state_id: Joi.number().integer().positive().allow(null).optional(),
  district_id: Joi.number().integer().positive().allow(null).optional(),
  city_id: Joi.number().integer().positive().allow(null).optional(),
  locality_id: Joi.number().integer().positive().allow(null).optional(),
  society_id: Joi.number().integer().positive().allow(null).optional(),
  pincode: Joi.string().trim().max(20).allow('', null).optional(),
  city_name: Joi.string().trim().max(150).allow('', null).optional(),
  locality_name: Joi.string().trim().max(150).allow('', null).optional(),
};

export const quoteOrderSchema = Joi.object({
  business_id: Joi.number().integer().positive().required(),
  ...locationAndPromoFields,
  items: Joi.array().items(orderItemSchema).min(1).max(50).required(),
});

export const createOrderSchema = Joi.object({
  business_id: Joi.number().integer().positive().required(),
  customer_name: Joi.string().trim().min(2).max(255).required(),
  customer_phone: Joi.string()
    .trim()
    .custom((value, helpers) => {
      const cleaned = String(value || '').replace(/\s+/g, '');
      if (/[a-zA-Z]/.test(cleaned)) {
        return helpers.message('Mobile number must contain digits only (no letters or words).');
      }
      const digits = cleaned.replace(/^\+?91(?=\d{10}$)/, '');
      if (!/^\d{10}$/.test(digits) || /^(\d)\1{9}$/.test(digits)) {
        return helpers.message('Please enter a valid 10-digit mobile number.');
      }
      return digits;
    })
    .required(),
  customer_email: Joi.string().trim().email().allow('', null).optional(),
  customer_address: Joi.string().trim().max(1000).allow('', null).optional(),
  special_instructions: Joi.string().trim().max(1000).allow('', null).optional(),
  razorpay_order_id: Joi.string().trim().max(100).allow('', null).optional(),
  razorpay_payment_id: Joi.string().trim().max(100).allow('', null).optional(),
  razorpay_signature: Joi.string().trim().max(255).allow('', null).optional(),
  ...locationAndPromoFields,
  items: Joi.array().items(orderItemSchema).min(1).max(50).required(),
});

export const updateOrderStatusSchema = Joi.object({
  status: Joi.string()
    .valid(
      'accepted',
      'preparing',
      'ready_for_pickup',
      'out_for_delivery',
      'completed',
      'cancelled',
      'returned',
      'refunded'
    )
    .required(),
  note: Joi.string().trim().max(500).allow('', null).optional(),
  reason: Joi.string().trim().max(500).allow('', null).optional(),
});

export const cancelOrderSchema = Joi.object({
  reason: Joi.string().trim().max(500).allow('', null).optional(),
});

export const createRazorpayOrderSchema = Joi.object({
  amount: Joi.number().positive().optional(),
  business_id: Joi.number().integer().positive().optional(),
  delivery_type: Joi.string().valid('home_delivery', 'store_pickup').optional(),
  promo_code: Joi.string().trim().max(50).allow('', null).optional(),
  items: Joi.array().items(orderItemSchema).min(1).max(50).optional(),
  currency: Joi.string().trim().default('INR').optional(),
  receipt: Joi.string().trim().max(50).allow('', null).optional(),
  notes: Joi.object().optional(),
}).or('amount', 'items');

export const verifyRazorpayPaymentSchema = Joi.object({
  order_id: Joi.alternatives().try(Joi.string().trim(), Joi.number()).optional(),
  razorpay_order_id: Joi.string().trim().required(),
  razorpay_payment_id: Joi.string().trim().required(),
  razorpay_signature: Joi.string().trim().allow('', null).optional(),
});

export const refundOrderSchema = Joi.object({
  amount: Joi.number().positive().optional(),
  reason: Joi.string().trim().max(500).allow('', null).optional(),
});


