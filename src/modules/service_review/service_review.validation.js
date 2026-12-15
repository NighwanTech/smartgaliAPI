import Joi from 'joi';

export const createReviewSchema = Joi.object({
  booking_id: Joi.number().integer().positive().optional(),
  service_id: Joi.number().integer().positive().optional(),
  listing_id: Joi.number().integer().positive().optional(),
  rating: Joi.number().integer().min(1).max(5).required(),
  comment: Joi.string().trim().min(2).max(5000).required(),
  photos: Joi.array().items(Joi.string()).optional(),
  images: Joi.array().items(Joi.string()).optional(),
  aspects: Joi.object().optional(),
  badges: Joi.array().items(Joi.string()).optional(),
}).or('booking_id', 'service_id', 'listing_id').unknown(true);

export const updateReviewSchema = Joi.object({
  rating: Joi.number().integer().min(1).max(5).optional(),
  comment: Joi.string().trim().min(2).max(5000).optional(),
  photos: Joi.array().items(Joi.string()).optional(),
  images: Joi.array().items(Joi.string()).optional(),
  aspects: Joi.object().optional(),
  badges: Joi.array().items(Joi.string()).optional(),
}).min(1).unknown(true);
