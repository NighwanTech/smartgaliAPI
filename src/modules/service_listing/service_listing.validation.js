import Joi from 'joi';

const packageItemSchema = Joi.object({
  package_level_id: Joi.number().integer().positive().allow(null).optional(),
  name: Joi.string().trim().max(150).required(),
  description: Joi.string().trim().max(1000).allow(null, '').optional(),
  price: Joi.number().min(0).max(9999999.99).required(),
  duration_minutes: Joi.number().integer().min(0).allow(null).optional(),
  included_items: Joi.array().items(Joi.string().trim().max(255)).default([]),
});

const addonItemSchema = Joi.object({
  addon_type_id: Joi.number().integer().positive().allow(null).optional(),
  name: Joi.string().trim().max(150).required(),
  description: Joi.string().trim().max(1000).allow(null, '').optional(),
  price: Joi.number().min(0).max(9999999.99).required(),
  is_enabled: Joi.boolean().default(true),
});

export const coverageAreaItemSchema = Joi.object({
  id: Joi.alternatives().try(Joi.number().integer().positive(), Joi.string().trim().max(100)).allow(null, '').optional(),
  coverage_scope: Joi.string().valid('PUBLIC', 'SOCIETY', 'SOCIETY_AND_PUBLIC').default('PUBLIC'),
  coverage_method: Joi.string().valid('RADIUS', 'LOCALITY', 'PINCODE', 'CITY', 'SOCIETY').default('RADIUS'),
  area_name: Joi.string().trim().max(255).allow(null, '').optional(),
  state_id: Joi.number().integer().positive().allow(null).optional(),
  district_id: Joi.number().integer().positive().allow(null).optional(),
  city_id: Joi.number().integer().positive().allow(null).optional(),
  city_name: Joi.string().trim().max(150).allow(null, '').optional(),
  locality_id: Joi.number().integer().positive().allow(null).optional(),
  locality_name: Joi.string().trim().max(150).allow(null, '').optional(),
  pincode_id: Joi.number().integer().positive().allow(null).optional(),
  pincode: Joi.string().trim().max(20).allow(null, '').optional(),
  society_id: Joi.number().integer().positive().allow(null).optional(),
  origin_latitude: Joi.number().min(-90).max(90).allow(null).optional(),
  origin_longitude: Joi.number().min(-180).max(180).allow(null).optional(),
  origin_address: Joi.string().trim().max(255).allow(null, '').optional(),
  radius_option_id: Joi.number().integer().positive().allow(null).optional(),
  resolved_radius_km: Joi.number().min(0.5).allow(null).optional(),
  custom_radius_km: Joi.number().min(0.5).allow(null).optional(),
  radius_km: Joi.number().min(0.5).allow(null).optional(),
  radius_label: Joi.string().trim().max(120).allow(null, '').optional(),
  society_access_status: Joi.string().trim().max(50).allow(null, '').optional(),
  is_active: Joi.boolean().default(true),
  display_order: Joi.number().integer().min(0).default(0),
}).unknown(true);

const clockStringSchema = Joi.string()
  .trim()
  .pattern(/^([01]?\d|2[0-3]):[0-5]\d(\s?(AM|PM))?$/i)
  .messages({ 'string.pattern.base': 'Clock time must be in HH:mm or hh:mm AM/PM format' });

export const customSlotItemSchema = Joi.object({
  id: Joi.string().trim().max(80).allow(null, '').optional(),
  startTime: clockStringSchema.required(),
  endTime: clockStringSchema.required(),
  label: Joi.string().trim().max(100).allow(null, '').optional(),
  capacity: Joi.number().integer().min(1).max(50).default(1),
  isActive: Joi.boolean().default(true),
  weekdays: Joi.array().items(Joi.number().integer().min(1).max(7)).optional(),
});

const dateOverrideEntrySchema = Joi.object({
  isClosed: Joi.boolean().default(false),
  reason: Joi.string().trim().max(255).allow(null, '').optional(),
  blockedSlots: Joi.array().items(Joi.string().trim().max(100)).default([]),
  slotCapacityOverrides: Joi.object().pattern(
    Joi.string().trim().max(100),
    Joi.number().integer().min(0).max(50),
  ).default({}),
  extraSlots: Joi.array().items(customSlotItemSchema).default([]),
}).unknown(true);

export const slotConfigSchema = Joi.object({
  schedulingMode: Joi.string().valid('AUTO', 'CUSTOM', 'HYBRID').default('AUTO'),
  useProviderDefaults: Joi.boolean().default(false),
  workingDays: Joi.array().items(Joi.number().integer().min(1).max(7)).min(1).max(7).optional(),
  weeklySchedule: Joi.array().items(Joi.object({
    dayName: Joi.string().trim().max(20).optional(),
    weekday: Joi.number().integer().min(1).max(7).required(),
    isWorking: Joi.boolean().required(),
    startTime: clockStringSchema.required(),
    endTime: clockStringSchema.required(),
  })).optional(),
  openingTime: clockStringSchema.optional(),
  closingTime: clockStringSchema.optional(),
  slotDurationMinutes: Joi.number().integer().min(15).max(480).allow(null).optional(),
  bufferDurationMinutes: Joi.number().integer().min(0).max(180).allow(null).optional(),
  capacity: Joi.number().integer().min(1).max(50).allow(null).optional(),
  maxBookingsPerDay: Joi.number().integer().min(1).max(200).allow(null).optional(),
  minLeadTimeMinutes: Joi.number().integer().min(0).max(4320).allow(null).optional(),
  bookingHorizonDays: Joi.number().integer().min(1).max(180).allow(null).optional(),
  acceptSameDayEmergency: Joi.boolean().optional(),
  lunchBreak: Joi.object({
    enabled: Joi.boolean().default(false),
    startTime: clockStringSchema.allow(null, '').optional(),
    endTime: clockStringSchema.allow(null, '').optional(),
  }).optional(),
  customSlots: Joi.array().items(customSlotItemSchema).max(60).default([]),
  disabledDefaultSlots: Joi.array().items(Joi.string().trim().max(100)).max(100).default([]),
  dateOverrides: Joi.object().pattern(
    Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/),
    dateOverrideEntrySchema,
  ).default({}),
  exceptions: Joi.array().items(Joi.object({
    id: Joi.string().optional(),
    date: Joi.alternatives().try(Joi.date().iso(), Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/)).required(),
    reason: Joi.string().trim().max(255).allow(null, '').optional(),
    isFullDay: Joi.boolean().default(true),
  })).default([]),
}).unknown(true);

export const dateSlotOverrideActionSchema = Joi.object({
  date: Joi.string().trim().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  isClosed: Joi.boolean().optional(),
  reason: Joi.string().trim().max(255).allow(null, '').optional(),
  slot: Joi.string().trim().max(100).allow(null, '').optional(),
  isBlocked: Joi.boolean().optional(),
  capacityOverride: Joi.number().integer().min(0).max(50).allow(null).optional(),
  extraSlot: customSlotItemSchema.optional(),
  removeExtraSlotId: Joi.string().trim().max(80).optional(),
});

export const createListingSchema = Joi.object({
  title: Joi.string().trim().min(3).max(255).required(),
  description: Joi.string().trim().max(5000).allow(null, '').optional(),
  price: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  duration: Joi.string().trim().max(100).allow(null, '').optional(),
  category_id: Joi.number().integer().positive().allow(null).optional(),
  service_subcategory_id: Joi.number().integer().positive().allow(null).optional(),
  highlights: Joi.array().items(Joi.string().trim().max(255)).default([]),
  safe_terms: Joi.string().trim().max(2000).allow(null, '').optional(),
  images: Joi.array().items(Joi.string().uri().max(500)).default([]),
  is_available: Joi.boolean().default(true),
  provider_id: Joi.number().integer().positive().optional(),

  // Coverage Scope & Multi-Coverage Areas
  coverage_scope: Joi.string().valid('PUBLIC', 'SOCIETY', 'SOCIETY_AND_PUBLIC').default('PUBLIC'),
  coverage_areas: Joi.array().items(coverageAreaItemSchema).default([]),

  // Enterprise Service Master References
  pricing_model_id: Joi.number().integer().positive().allow(null).optional(),
  pricing_unit_id: Joi.number().integer().positive().allow(null).optional(),
  duration_option_id: Joi.number().integer().positive().allow(null).optional(),
  min_duration_id: Joi.number().integer().positive().allow(null).optional(),
  buffer_option_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_fee_type_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_adjustment_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_fee: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  hourly_rate: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  material_policy_id: Joi.number().integer().positive().allow(null).optional(),
  charge_type_id: Joi.number().integer().positive().allow(null).optional(),
  warranty_option_id: Joi.number().integer().positive().allow(null).optional(),
  execution_method_id: Joi.number().integer().positive().allow(null).optional(),
  service_area_type_id: Joi.number().integer().positive().allow(null).optional(),
  radius_option_id: Joi.number().integer().positive().allow(null).optional(),
  slot_duration_id: Joi.number().integer().positive().allow(null).optional(),
  booking_capacity_id: Joi.number().integer().positive().allow(null).optional(),
  slot_config: slotConfigSchema.allow(null).optional(),

  // Child Packages & Addons
  packages: Joi.array().items(packageItemSchema).default([]),
  addons: Joi.array().items(addonItemSchema).default([]),
});

export const updateListingSchema = Joi.object({
  title: Joi.string().trim().min(3).max(255).optional(),
  description: Joi.string().trim().max(5000).allow(null, '').optional(),
  price: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  duration: Joi.string().trim().max(100).allow(null, '').optional(),
  category_id: Joi.number().integer().positive().allow(null).optional(),
  service_subcategory_id: Joi.number().integer().positive().allow(null).optional(),
  highlights: Joi.array().items(Joi.string().trim().max(255)).optional(),
  safe_terms: Joi.string().trim().max(2000).allow(null, '').optional(),
  images: Joi.array().items(Joi.string().uri().max(500)).optional(),
  is_available: Joi.boolean().optional(),

  // Coverage Scope & Multi-Coverage Areas
  coverage_scope: Joi.string().valid('PUBLIC', 'SOCIETY', 'SOCIETY_AND_PUBLIC').optional(),
  coverage_areas: Joi.array().items(coverageAreaItemSchema).optional(),

  // Enterprise Service Master References
  pricing_model_id: Joi.number().integer().positive().allow(null).optional(),
  pricing_unit_id: Joi.number().integer().positive().allow(null).optional(),
  duration_option_id: Joi.number().integer().positive().allow(null).optional(),
  min_duration_id: Joi.number().integer().positive().allow(null).optional(),
  buffer_option_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_fee_type_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_adjustment_id: Joi.number().integer().positive().allow(null).optional(),
  inspection_fee: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  hourly_rate: Joi.number().min(0).max(9999999.99).allow(null).optional(),
  material_policy_id: Joi.number().integer().positive().allow(null).optional(),
  charge_type_id: Joi.number().integer().positive().allow(null).optional(),
  warranty_option_id: Joi.number().integer().positive().allow(null).optional(),
  execution_method_id: Joi.number().integer().positive().allow(null).optional(),
  service_area_type_id: Joi.number().integer().positive().allow(null).optional(),
  radius_option_id: Joi.number().integer().positive().allow(null).optional(),
  slot_duration_id: Joi.number().integer().positive().allow(null).optional(),
  booking_capacity_id: Joi.number().integer().positive().allow(null).optional(),
  slot_config: slotConfigSchema.allow(null).optional(),

  // Child Packages & Addons
  packages: Joi.array().items(packageItemSchema).optional(),
  addons: Joi.array().items(addonItemSchema).optional(),
});

export const moderateListingSchema = Joi.object({
  moderation_status: Joi.string().valid('approved', 'rejected', 'suspended', 'pending', 'under_review', 'paused', 'active').required(),
  moderation_remarks: Joi.string().trim().max(1000).allow(null, '').optional(),
  is_available: Joi.boolean().optional(),
});

export const queryListingsSchema = Joi.object({
  category_id: Joi.number().integer().positive().optional(),
  service_subcategory_id: Joi.number().integer().positive().optional(),
  pricing_model_id: Joi.number().integer().positive().optional(),
  execution_method_id: Joi.number().integer().positive().optional(),
  search: Joi.string().trim().max(100).allow(null, '').optional(),
  city: Joi.string().trim().max(100).allow(null, '').optional(),
  city_name: Joi.string().trim().max(100).allow(null, '').optional(),
  locality: Joi.string().trim().max(100).allow(null, '').optional(),
  locality_name: Joi.string().trim().max(100).allow(null, '').optional(),
  pincode: Joi.string().trim().pattern(/^\d{6}$/).allow(null, '').optional(),
  state_id: Joi.number().integer().positive().optional(),
  district_id: Joi.number().integer().positive().optional(),
  city_id: Joi.number().integer().positive().optional(),
  locality_id: Joi.number().integer().positive().optional(),
  pincode_id: Joi.number().integer().positive().optional(),
  lat: Joi.number().min(-90).max(90).optional(),
  lng: Joi.number().min(-180).max(180).optional(),
  lon: Joi.number().min(-180).max(180).optional(),
  latitude: Joi.number().min(-90).max(90).optional(),
  longitude: Joi.number().min(-180).max(180).optional(),
  radius: Joi.number().min(0.1).max(500).optional(),
  radius_km: Joi.number().min(0.1).max(500).optional(),
  society_id: Joi.number().integer().positive().optional(),
  min_price: Joi.number().min(0).optional(),
  max_price: Joi.number().min(0).optional(),
  sort_by: Joi.string().valid('recommended', 'distance', 'rating', 'price_asc', 'price_desc', 'newest').allow(null, '').optional(),
  sort: Joi.string().valid('recommended', 'distance', 'rating', 'price_asc', 'price_desc', 'newest', 'relevance', 'featured').allow(null, '').optional(),
  verified_only: Joi.alternatives().try(Joi.boolean(), Joi.string().valid('true', 'false')).optional(),
  is_verified: Joi.alternatives().try(Joi.boolean(), Joi.string().valid('true', 'false')).optional(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(200).default(50),
});
