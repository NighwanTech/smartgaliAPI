/**
 * In-Process Outbox Relay — Enterprise Fallback & Instant Dispatcher
 * ─────────────────────────────────────────────────────────────────────────────
 * Ensures transactional outbox events (Society Announcements/Polls/Alerts,
 * Community Polls/Announcements/Invites/Join Requests, Events & Invitations,
 * and Chat) always deliver persistent notifications, Socket.IO events, and FCM
 * pushes even in single-process deployments where Redis or a separate worker
 * process is unavailable.
 */

import { Op } from 'sequelize';
import { logger } from '../../utils/logger.js';
import { getIsRedisAvailable } from '../../config/redis.js';
import OutboxEvent from './outbox_event.model.js';
import { OUTBOX_STATUS } from './outbox.events.js';
import { processEvent } from './outbox.processor.js';
import { publishOutboxEvent } from './outbox.publisher.js';
import {
  registerOutboxCreateListener,
  clearOutboxCreateListeners,
} from './outbox.service.js';
import { dispatchChatMessagePush } from '../../infrastructure/notifications/index.js';

let relayTimer = null;
let relayContext = { io: null, dispatchChatPush: dispatchChatMessagePush };
const inFlightIds = new Set();
let isSweepRunning = false;

export const dispatchOutboxRecord = async (outboxEvent) => {
  if (!outboxEvent?.id) return;
  const key = String(outboxEvent.id);
  if (inFlightIds.has(key)) return;
  inFlightIds.add(key);

  try {
    // When external BullMQ worker + Redis are explicitly enabled, push to queue
    // first so dedicated workers handle heavy fan-out cleanly.
    if (getIsRedisAvailable() && process.env.OUTBOX_EXTERNAL_WORKER === 'true') {
      const queued = await publishOutboxEvent(outboxEvent);
      if (queued?.ok) return;
    }

    await processEvent(outboxEvent, relayContext);
  } catch (err) {
    logger.warn('OUTBOX_RELAY', 'dispatch_failed', {
      eventId: outboxEvent.id,
      eventType: outboxEvent.event_type,
      error: err?.message || err,
    });
  } finally {
    inFlightIds.delete(key);
  }
};

export const sweepPendingOutboxEvents = async () => {
  if (isSweepRunning) return;
  isSweepRunning = true;
  try {
    // If an external worker is active, wait a short grace window before reclaiming.
    const externalWorker = getIsRedisAvailable() && process.env.OUTBOX_EXTERNAL_WORKER === 'true';
    const cutoff = externalWorker ? new Date(Date.now() - 10000) : new Date();

    const rows = await OutboxEvent.findAll({
      where: {
        status: OUTBOX_STATUS.PENDING,
        available_at: { [Op.lte]: cutoff },
      },
      order: [['available_at', 'ASC'], ['id', 'ASC']],
      limit: 50,
    });

    for (const row of rows) {
      await dispatchOutboxRecord(row);
    }
  } catch (err) {
    logger.warn('OUTBOX_RELAY', 'sweep_failed', { error: err?.message || err });
  } finally {
    isSweepRunning = false;
  }
};

export const startInProcessOutboxRelay = ({ io = null, intervalMs = 5000 } = {}) => {
  relayContext = {
    io,
    dispatchChatPush: dispatchChatMessagePush,
  };

  registerOutboxCreateListener((outboxEvent) => {
    setImmediate(() => {
      dispatchOutboxRecord(outboxEvent).catch(() => {});
    });
  });

  if (!relayTimer) {
    relayTimer = setInterval(() => {
      sweepPendingOutboxEvents().catch(() => {});
    }, intervalMs);
    if (typeof relayTimer.unref === 'function') {
      relayTimer.unref();
    }
  }

  // Run an initial non-blocking recovery sweep right after server boot
  setImmediate(() => {
    sweepPendingOutboxEvents().catch(() => {});
  });
};

export const stopInProcessOutboxRelay = () => {
  clearOutboxCreateListeners();
  if (relayTimer) {
    clearInterval(relayTimer);
    relayTimer = null;
  }
  inFlightIds.clear();
};

export default {
  dispatchOutboxRecord,
  sweepPendingOutboxEvents,
  startInProcessOutboxRelay,
  stopInProcessOutboxRelay,
};
