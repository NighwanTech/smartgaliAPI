import { Op } from 'sequelize';
import OutboxEvent from './outbox_event.model.js';
import { OUTBOX_STATUS } from './outbox.events.js';

const createListeners = new Set();

export const registerOutboxCreateListener = (listener) => {
  if (typeof listener === 'function') createListeners.add(listener);
  return () => createListeners.delete(listener);
};

export const clearOutboxCreateListeners = () => {
  createListeners.clear();
};

const notifyCreateListeners = (record, transaction = null) => {
  if (!record || createListeners.size === 0) return;
  const fire = () => {
    for (const listener of createListeners) {
      try {
        Promise.resolve(listener(record)).catch(() => {});
      } catch (_) {}
    }
  };
  if (transaction && typeof transaction.afterCommit === 'function') {
    transaction.afterCommit(fire);
  } else {
    fire();
  }
};

/**
 * Create a single outbox event (optionally inside an existing transaction).
 * Idempotent on (event_type, aggregate_type, aggregate_id) unique constraint.
 */
export const createEvent = async (eventData, options = {}) => {
  const {
    event_type,
    aggregate_type,
    aggregate_id,
    payload,
    status = OUTBOX_STATUS.PENDING,
    available_at = new Date(),
  } = eventData;

  try {
    const created = await OutboxEvent.create({
      event_type,
      aggregate_type,
      aggregate_id,
      payload,
      status,
      attempts: 0,
      available_at,
      processed_at: null,
      last_error: null,
    }, options);
    notifyCreateListeners(created, options.transaction);
    return created;
  } catch (err) {
    if (
      err.name === 'SequelizeUniqueConstraintError' ||
      (err.message && err.message.includes('Duplicate entry'))
    ) {
      // Idempotent: event for this aggregate already registered
      const existing = await OutboxEvent.findOne({
        where: { event_type, aggregate_type, aggregate_id },
        transaction: options.transaction,
      }).catch(() => null);
      if (existing) return existing;
    }
    throw err;
  }
};

/**
 * Bulk-create outbox events (optionally inside an existing transaction).
 */
export const createEvents = async (events, options = {}) => {
  if (!events?.length) return [];
  return OutboxEvent.bulkCreate(
    events.map((e) => ({
      event_type: e.event_type,
      aggregate_type: e.aggregate_type,
      aggregate_id: e.aggregate_id,
      payload: e.payload,
      status: e.status ?? OUTBOX_STATUS.PENDING,
      attempts: 0,
      available_at: e.available_at ?? new Date(),
      processed_at: null,
      last_error: null,
    })),
    { ignoreDuplicates: true, ...options },
  );
};

/**
 * Fetch pending events ready for processing (for Phase 4 worker).
 */
export const getPendingEvents = async ({ limit = 50, now = new Date() } = {}) => {
  return OutboxEvent.findAll({
    where: {
      status: OUTBOX_STATUS.PENDING,
      available_at: { [Op.lte]: now },
    },
    order: [['available_at', 'ASC'], ['id', 'ASC']],
    limit,
  });
};

/**
 * Mark event as processing and increment attempts.
 */
export const markProcessing = async (eventId, options = {}) => {
  const event = await OutboxEvent.findByPk(eventId, options);
  if (!event) return null;

  event.status = OUTBOX_STATUS.PROCESSING;
  event.attempts = (event.attempts || 0) + 1;
  event.last_error = null;
  await event.save(options);
  return event;
};

/**
 * Mark event as successfully published.
 */
export const markPublished = async (eventId, options = {}) => {
  const event = await OutboxEvent.findByPk(eventId, options);
  if (!event) return null;

  event.status = OUTBOX_STATUS.PUBLISHED;
  event.processed_at = new Date();
  event.last_error = null;
  await event.save(options);
  return event;
};

/**
 * Mark event as failed; optionally schedule retry via available_at.
 */
export const markFailed = async (eventId, error, { availableAt } = {}, options = {}) => {
  const event = await OutboxEvent.findByPk(eventId, options);
  if (!event) return null;

  const message = typeof error === 'string'
    ? error
    : (error?.message || 'Unknown outbox processing error');

  event.status = OUTBOX_STATUS.FAILED;
  event.last_error = message.slice(0, 2000);
  if (availableAt) {
    event.available_at = availableAt;
  }
  await event.save(options);
  return event;
};

export default {
  createEvent,
  createEvents,
  getPendingEvents,
  markProcessing,
  markPublished,
  markFailed,
  registerOutboxCreateListener,
  clearOutboxCreateListeners,
};