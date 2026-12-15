import { Op } from 'sequelize';
import Notification from './notification.model.js';
import User from '../user/user.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import NotificationPreference from '../profile/notification_preference.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
// ── FCM push (non-blocking helper used by emitNotification) ──────────────────
import { sendToUser } from '../../infrastructure/notifications/push.service.js';
import { logger } from '../../utils/logger.js';

/**
 * Shape a raw Notification row into the stable contract the mobile client
 * consumes. Keeps API responses decoupled from internal column names.
 */
const serializeNotification = (n) => {
  let parsedData = n.data;
  if (typeof parsedData === 'string') {
    try {
      parsedData = JSON.parse(parsedData);
    } catch (_) {}
  }
  return {
    id: Number(n.id),
    title: n.title,
    message: n.message,
    type: n.type || 'info',
    data: parsedData ?? null,
    isRead: !!n.is_read,
    createdAt: n.created_at,
  };
};

const parseNotificationDataObj = (rawData) => {
  if (!rawData) return {};
  if (typeof rawData === 'object' && !Array.isArray(rawData)) return rawData;
  if (typeof rawData === 'string') {
    try {
      const parsed = JSON.parse(rawData);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return {};
};

export const matchesNotificationScope = (n, { scope, businessId = null, providerId = null } = {}) => {
  if (!scope) return true;
  const normalizedScope = String(scope).trim().toLowerCase();
  const data = parseNotificationDataObj(n?.data);
  const type = String(n?.type || '').trim().toLowerCase();
  const title = String(n?.title || '').trim().toLowerCase();
  const prefKey = String(data.preferenceKey || '').trim().toLowerCase();
  const explicitRole = String(
    data.profileRole || data.targetRole || data.role || ''
  ).trim().toLowerCase();
  const rawBizId = data.businessId ?? data.business_id ?? null;
  const rawProvId = data.providerId ?? data.provider_id ?? null;
  const parsedBizId = rawBizId != null && rawBizId !== '' ? Number(rawBizId) : null;
  const parsedProvId = rawProvId != null && rawProvId !== '' ? Number(rawProvId) : null;

  if (normalizedScope === 'business') {
    if (explicitRole && explicitRole !== 'business') return false;
    if (data.isProvider === true) return false;
    if (businessId != null && parsedBizId != null && Number(businessId) !== parsedBizId) return false;
    if (parsedProvId != null && parsedBizId == null) return false;
    if (
      type.startsWith('booking') ||
      type.startsWith('service_') ||
      type.startsWith('provider') ||
      type.startsWith('visitor') ||
      type.startsWith('complaint') ||
      type.startsWith('post_') ||
      type.startsWith('society_') ||
      type === 'alert' ||
      type === 'document_verification'
    ) {
      return explicitRole === 'business' || parsedBizId != null;
    }
    return (
      explicitRole === 'business' ||
      parsedBizId != null ||
      type.startsWith('business') ||
      type === 'order' ||
      type === 'new_order' ||
      type === 'low_stock' ||
      type === 'out_of_stock' ||
      type === 'product_approval' ||
      title.includes('business')
    );
  }

  if (normalizedScope === 'provider') {
    if (explicitRole && explicitRole !== 'provider') return false;
    if (data.isProvider === false) return false;
    if (providerId != null && parsedProvId != null && Number(providerId) !== parsedProvId) return false;
    if (parsedBizId != null && parsedProvId == null) return false;
    if (
      type.startsWith('business') ||
      type === 'order' ||
      type === 'new_order' ||
      type === 'low_stock' ||
      type === 'out_of_stock' ||
      type.startsWith('visitor') ||
      type.startsWith('complaint') ||
      type.startsWith('post_') ||
      type.startsWith('society_') ||
      type === 'alert'
    ) {
      return explicitRole === 'provider' || data.isProvider === true || parsedProvId != null;
    }
    return (
      explicitRole === 'provider' ||
      data.isProvider === true ||
      parsedProvId != null ||
      type.startsWith('provider') ||
      type.startsWith('booking') ||
      type.startsWith('service_') ||
      type.startsWith('society_service_') ||
      type === 'document_verification' ||
      type.startsWith('payout') ||
      type.startsWith('settlement') ||
      prefKey === 'booking_requests' ||
      prefKey === 'job_reminders' ||
      prefKey === 'booking_status' ||
      prefKey === 'customer_reviews' ||
      prefKey === 'service_reviews' ||
      prefKey === 'settlements_payouts' ||
      title.includes('provider') ||
      title.includes('service listing') ||
      title.includes('service request')
    );
  }

  if (normalizedScope === 'resident' || normalizedScope === 'society_admin') {
    if (explicitRole === 'business' || explicitRole === 'provider') return false;
    if (explicitRole === 'worker' || explicitRole === 'guard') return false;
    if (data.isProvider === true) return false;
    if (parsedBizId != null && explicitRole !== 'resident' && type === 'business_order') return false;
    if (
      type.startsWith('business_') ||
      type === 'new_order' ||
      type === 'low_stock' ||
      type === 'out_of_stock' ||
      type === 'product_approval' ||
      type === 'booking_request' ||
      type === 'booking_payment_received' ||
      type === 'booking_rescheduled' ||
      type === 'provider_verified' ||
      type === 'document_verification' ||
      type === 'service_listing' ||
      type === 'service_review' ||
      type === 'service_request_review' ||
      type.startsWith('service_') ||
      type.startsWith('provider') ||
      type.startsWith('society_service_') ||
      type === 'society_guard'
    ) {
      return false;
    }

    // Legacy untagged provider / business / guard records
    if (
      title.includes('service listing published') ||
      title.includes('service listing submitted') ||
      title.includes('security desk access granted') ||
      title.includes('new service booking request') ||
      title.includes('new service review received') ||
      title.includes('new order received') ||
      title.includes('new customer enquiry') ||
      title.includes('new shop follower') ||
      title.includes('store review') ||
      title.includes('business profile approved') ||
      title.includes('business profile rejected') ||
      title.includes('business document verified') ||
      title.includes('business document rejected')
    ) {
      return false;
    }

    // Strictly hide society-admin moderation/operations items from ordinary residents
    if (normalizedScope === 'resident') {
      if (explicitRole === 'society_admin' || explicitRole === 'admin' || explicitRole === 'super_admin') {
        return false;
      }
      if (
        title.includes('new complaint raised') ||
        title.includes('task accepted by worker') ||
        title.includes('complaint resolved by worker') ||
        title.includes('new member join request') ||
        title.includes('new service provider request') ||
        title.includes('resident document submitted')
      ) {
        return false;
      }
    }

    return true;
  }

  return true;
};

const preferenceColumns = new Set([
  'society_announcements',
  'complaint_updates',
  'visitor_alerts',
  'event_reminders',
  'community_chat',
  'promotional_offers',
  'booking_requests',
  'customer_messages',
  'weekly_digest',
  'invoices_receipts',
]);

const preferenceForNotification = (notificationData) => {
  const explicit = notificationData.data?.preferenceKey;
  if (preferenceColumns.has(explicit)) return explicit;
  if (notificationData.type === 'message') return 'community_chat';
  if (notificationData.type === 'reminder') return 'event_reminders';
  if (notificationData.type === 'alert') return 'society_announcements';
  return null;
};


/**
 * Authoritative provider notification preference checker.
 * Maps notification types and preferenceKeys to provider notification preferences:
 * - notifBookings: New Booking Requests
 * - notifStatusReminders: Job Reminders & Status Alerts
 * - notifReviews: Customer Reviews & Feedback
 * - notifPayouts: Settlements & Payout Updates
 */
export const isProviderNotificationAllowed = async (userId, notificationData) => {
  if (!userId) return true;
  try {
    const profile = await ServiceProviderProfile.findOne({
      where: { user_id: userId, is_deleted: false },
      attributes: ['notification_preferences'],
    });
    if (!profile) return true; // Recipient is not a service provider, do not suppress

    const rawPrefs = profile.notification_preferences;
    let prefs = {};
    if (typeof rawPrefs === 'string') {
      try { prefs = JSON.parse(rawPrefs); } catch (_) {}
    } else if (rawPrefs && typeof rawPrefs === 'object') {
      prefs = rawPrefs;
    }

    const type = (notificationData.type || '').toLowerCase();
    const explicitKey = notificationData.data?.preferenceKey || notificationData.preferenceKey;
    const target = notificationData.data?.target;
    const isProvider = notificationData.data?.isProvider;

    // 1. New Booking Requests
    const isBookingRequest =
      explicitKey === 'booking_requests' ||
      explicitKey === 'new_booking_requests' ||
      type === 'booking_request' ||
      type === 'new_booking' ||
      (type === 'service_booking' && target === 'booking' && isProvider !== false);

    if (isBookingRequest) {
      const allowed = prefs.notifBookings !== undefined
        ? Boolean(prefs.notifBookings)
        : (prefs.newBookingRequests !== undefined ? Boolean(prefs.newBookingRequests) : true);
      if (!allowed) {
        logger.info('emitNotification: suppressed by provider notifBookings preference', { userId, type });
        return false;
      }
    }

    // 2. Job Reminders & Status Alerts
    const isStatusOrReminder =
      explicitKey === 'job_reminders' ||
      explicitKey === 'booking_status' ||
      explicitKey === 'status_alerts' ||
      type === 'job_reminder' ||
      type === 'booking_reminder' ||
      type === 'booking_status' ||
      type === 'booking_cancelled' ||
      type === 'booking_confirmed' ||
      type === 'booking_in_progress' ||
      type === 'booking_completed' ||
      (type.startsWith('booking_') && type !== 'booking_request');

    if (isStatusOrReminder) {
      const allowed = prefs.notifStatusReminders !== undefined
        ? Boolean(prefs.notifStatusReminders)
        : (prefs.jobReminders !== undefined ? Boolean(prefs.jobReminders) : true);
      if (!allowed) {
        logger.info('emitNotification: suppressed by provider notifStatusReminders preference', { userId, type });
        return false;
      }
    }

    // 3. Customer Reviews & Feedback
    const isReview =
      explicitKey === 'customer_reviews' ||
      explicitKey === 'service_reviews' ||
      type === 'service_review' ||
      type === 'customer_review' ||
      type === 'review_received' ||
      type === 'rating_received' ||
      target === 'review';

    if (isReview) {
      const allowed = prefs.notifReviews !== undefined
        ? Boolean(prefs.notifReviews)
        : (prefs.customerReviews !== undefined ? Boolean(prefs.customerReviews) : true);
      if (!allowed) {
        logger.info('emitNotification: suppressed by provider notifReviews preference', { userId, type });
        return false;
      }
    }

    // 4. Settlements & Payout Updates
    const isPayout =
      explicitKey === 'settlements_payouts' ||
      explicitKey === 'payout_updates' ||
      explicitKey === 'payouts' ||
      type === 'payout' ||
      type === 'settlement' ||
      type === 'payout_processed' ||
      type === 'earnings_settled' ||
      type === 'payout_update' ||
      target === 'payout';

    if (isPayout) {
      const allowed = prefs.notifPayouts !== undefined
        ? Boolean(prefs.notifPayouts)
        : (prefs.settlementsPayouts !== undefined ? Boolean(prefs.settlementsPayouts) : true);
      if (!allowed) {
        logger.info('emitNotification: suppressed by provider notifPayouts preference', { userId, type });
        return false;
      }
    }

    return true;
  } catch (err) {
    logger.error('isProviderNotificationAllowed error', { userId, error: err.message });
    return true;
  }
};

export const createNotification = async (notificationData) => {
  if (notificationData.user_id) {
    // 1. Authoritative check for Service Provider notification preferences
    const allowedForProvider = await isProviderNotificationAllowed(notificationData.user_id, notificationData);
    if (!allowedForProvider) return null;

    // 2. Standard Resident / Society notification preference check
    const preference = preferenceForNotification(notificationData);
    if (preference) {
      const row = await NotificationPreference.findOne({
        where: { user_id: notificationData.user_id, is_deleted: false },
        attributes: [preference],
      });
      if (row && row[preference] === false) return null;
    }
  }
  return await Notification.create(notificationData);
};

// ── Per-user, real-time notification feed ─────────────────────────────────────

/**
 * Paginated notification feed scoped strictly to the authenticated user.
 * Supports optional category filter by type[] array.
 */
export const getUserNotifications = async (userId, {
  page = 1,
  limit = 20,
  unreadOnly = false,
  types = null,       // NEW: category filter e.g. ['alert','system','reminder']
  scope = null,       // 'business' | 'provider' | 'resident'
  businessId = null,
  providerId = null,
} = {}) => {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const safePage = Math.max(Number(page) || 1, 1);
  const offset = (safePage - 1) * safeLimit;

  const where = { user_id: userId, is_deleted: false };
  if (unreadOnly) where.is_read = false;
  if (Array.isArray(types) && types.length > 0) {
    where.type = types;
  }

  if (scope) {
    const scopeOpts = {
      scope,
      businessId: businessId != null && businessId !== '' ? Number(businessId) : null,
      providerId: providerId != null && providerId !== '' ? Number(providerId) : null,
    };
    const allRows = await Notification.findAll({
      where: { user_id: userId, is_deleted: false },
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      limit: 250,
    });
    const scopedAll = allRows
      .map(serializeNotification)
      .filter((item) => matchesNotificationScope(item, scopeOpts));
    const scopedUnreadCount = scopedAll.filter((item) => !item.isRead).length;

    let filtered = scopedAll;
    if (unreadOnly) {
      filtered = filtered.filter((item) => !item.isRead);
    }
    if (Array.isArray(types) && types.length > 0) {
      const allowedTypes = new Set(types.map((t) => String(t).trim().toLowerCase()));
      filtered = filtered.filter((item) => allowedTypes.has(String(item.type).toLowerCase()));
    }

    const total = filtered.length;
    const pagedItems = filtered.slice(offset, offset + safeLimit);
    return {
      items: pagedItems,
      unreadCount: scopedUnreadCount,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit) || 1,
      },
    };
  }

  const { rows, count } = await Notification.findAndCountAll({
    where,
    order: [['created_at', 'DESC'], ['id', 'DESC']],
    limit: safeLimit,
    offset,
  });

  const unreadCount = await Notification.count({
    where: { user_id: userId, is_deleted: false, is_read: false },
  });

  return {
    items: rows.map(serializeNotification),
    unreadCount,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total: count,
      totalPages: Math.ceil(count / safeLimit) || 1,
    },
  };
};

/** Lightweight unread counter used by the notification bell badge poller. */
export const getUnreadCount = async (userId, { scope = null, businessId = null, providerId = null } = {}) => {
  if (scope) {
    const scopeOpts = {
      scope,
      businessId: businessId != null && businessId !== '' ? Number(businessId) : null,
      providerId: providerId != null && providerId !== '' ? Number(providerId) : null,
    };
    const unreadRows = await Notification.findAll({
      where: { user_id: userId, is_deleted: false, is_read: false },
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      limit: 250,
    });
    return unreadRows
      .map(serializeNotification)
      .filter((item) => matchesNotificationScope(item, scopeOpts)).length;
  }
  return await Notification.count({
    where: { user_id: userId, is_deleted: false, is_read: false },
  });
};

/** Mark a single notification read, only if it belongs to the caller. */
export const markAsRead = async (userId, id) => {
  const notification = await Notification.findOne({
    where: { id, user_id: userId, is_deleted: false },
  });
  if (!notification) return null;
  if (!notification.is_read) {
    await notification.update({ is_read: true, updated_by: userId, updatedAt: new Date() });
  }
  return serializeNotification(notification);
};

/** Mark every unread notification for the caller as read in one write. */
/** Mark a single notification as unread. */
export const markAsUnread = async (userId, id) => {
  const notification = await Notification.findOne({
    where: { id, user_id: userId, is_deleted: false },
  });
  if (!notification) return null;
  await notification.update({ is_read: false, updated_by: userId, updatedAt: new Date() });
  return serializeNotification(notification);
};

export const markAllAsRead = async (
  userId,
  { scope = null, businessId = null, providerId = null } = {}
) => {
  if (scope) {
    const scopeOpts = {
      scope,
      businessId: businessId != null && businessId !== '' ? Number(businessId) : null,
      providerId: providerId != null && providerId !== '' ? Number(providerId) : null,
    };
    const unreadRows = await Notification.findAll({
      where: { user_id: userId, is_deleted: false, is_read: false },
      attributes: ['id', 'type', 'title', 'message', 'data', 'is_read', 'created_at'],
      limit: 500,
    });
    const matchingIds = unreadRows
      .map(serializeNotification)
      .filter((item) => matchesNotificationScope(item, scopeOpts))
      .map((item) => item.id);
    if (matchingIds.length === 0) return 0;
    const [affected] = await Notification.update(
      { is_read: true, updated_by: userId, updatedAt: new Date() },
      { where: { id: matchingIds, user_id: userId, is_deleted: false } }
    );
    return affected;
  }
  const [affected] = await Notification.update(
    { is_read: true, updated_by: userId, updatedAt: new Date() },
    { where: { user_id: userId, is_deleted: false, is_read: false } }
  );
  return affected;
};

/** Mark all unread notifications for a specific chat thread as read (called when opening/reading chat). */
export const markChatNotificationsAsRead = async (userId, chatId) => {
  const numUserId = Number(userId);
  const numChatId = Number(chatId);
  if (!Number.isInteger(numUserId) || numUserId <= 0 || !Number.isInteger(numChatId) || numChatId <= 0) {
    return 0;
  }
  const unreadRows = await Notification.findAll({
    where: {
      user_id: numUserId,
      is_deleted: false,
      is_read: false,
      type: { [Op.in]: ['message', 'chat_message'] },
    },
    attributes: ['id', 'data'],
    limit: 100,
  });
  const matchingIds = unreadRows
    .filter((row) => Number(parseNotificationDataObj(row.data)?.chatId) === numChatId)
    .map((row) => row.id);
  if (matchingIds.length === 0) return 0;

  const [affected] = await Notification.update(
    { is_read: true, updated_by: numUserId, updatedAt: new Date() },
    { where: { id: { [Op.in]: matchingIds }, user_id: numUserId, is_deleted: false } }
  );
  return affected;
};

// ── Event-driven notification emitter ─────────────────────────────────────────

/** Resolve a friendly display name for a user, with safe fallbacks. */
export const resolveDisplayName = async (userId) => {
  try {
    const profile = await UserProfile.findOne({
      where: { user_id: userId },
      attributes: ['fullName'],
    });
    if (profile?.fullName) return profile.fullName;
    const user = await User.findByPk(userId, { attributes: ['userName'] });
    return user?.userName || 'Someone';
  } catch (_) {
    return 'Someone';
  }
};

/**
 * Enterprise-grade unified notification emitter.
 *
 * Guarantees:
 *  1. Never notifies a user about their OWN action (self-suppress).
 *  2. Respects per-user notification preferences before DB insert.
 *  3. Fires FCM push AFTER DB insert (non-blocking, fire-and-forget).
 *  4. Errors are swallowed — notification failure NEVER breaks the
 *     primary action (like/comment/follow) that triggered it.
 *  5. Resolves actor's display name automatically when actorId is set.
 *  6. Injects deep-link 	arget into data payload for mobile routing.
 *
 * @param {object} opts
 * @param {number}  opts.recipientId     — user who receives the notification
 * @param {number}  [opts.actorId]       — user who triggered the event
 * @param {string}  opts.type            — Notification.type enum
 * @param {string}  [opts.title]         — notification title (overrides auto)
 * @param {string}  [opts.message]       — notification body (overrides auto)
 * @param {object}  [opts.data]          — extra JSON payload (deep-link data)
 * @param {string}  [opts.preferenceKey] — maps to NotificationPreference column
 * @param {boolean} [opts.sendPush=true] — whether to also fire FCM push
 */
/**
 * Build merged WhatsApp-style chat notification payload when collapsing repeated
 * messages from the same chat thread into one unread row.
 */
export const mergeChatThreadNotificationPayload = ({
  existingData = null,
  existingTitle = null,
  existingMessage = null,
  incomingTitle = null,
  incomingMessage = '',
  incomingData = {},
  chatId,
  actorId = null,
  actorName = null,
  preferenceKey = null,
}) => {
  const prevData = parseNotificationDataObj(existingData);
  const nextDataObj = parseNotificationDataObj(incomingData);
  const cleanLine = String(incomingMessage || '').trim() || 'New message';
  const prevCount = existingTitle != null || existingMessage != null
    ? Math.max(1, Number(prevData.messageCount || 1))
    : 0;
  const incomingMsgId = nextDataObj.messageId ?? nextDataObj.latestMessageId ?? null;
  const prevLatestId = prevData.latestMessageId ?? prevData.messageId ?? null;
  const isDuplicateMessage =
    prevCount > 0 &&
    incomingMsgId != null &&
    prevLatestId != null &&
    String(incomingMsgId) === String(prevLatestId);

  const messageCount = isDuplicateMessage ? prevCount : prevCount + 1;
  const prevRecent = Array.isArray(prevData.recentMessages)
    ? prevData.recentMessages.map((m) => String(m)).filter(Boolean)
    : (existingMessage ? [String(prevData.latestMessageText || existingMessage)] : []);
  const recentMessages = isDuplicateMessage
    ? prevRecent.slice(-5)
    : [...prevRecent, cleanLine].slice(-5);

  const resolvedTitle =
    String(incomingTitle || nextDataObj.chatName || existingTitle || actorName || 'New Message').trim();
  const displayMessage =
    messageCount > 1 ? `${messageCount} new messages • ${cleanLine}` : cleanLine;

  return {
    title: resolvedTitle,
    message: displayMessage,
    data: {
      ...prevData,
      ...nextDataObj,
      kind: 'chat_message',
      target: 'chat',
      chatId: Number(chatId),
      actorId: actorId ?? prevData.actorId ?? null,
      actorName: actorName ?? prevData.actorName ?? null,
      ...(preferenceKey ? { preferenceKey } : {}),
      latestMessageId: incomingMsgId ?? prevLatestId,
      latestMessageText: cleanLine,
      messageCount,
      recentMessages,
    },
    messageCount,
    recentMessages,
    latestMessageText: cleanLine,
  };
};

// Dual signature support for emitNotification
export const emitNotification = async (firstArg, secondArg) => {
  let opts = {};
  if (typeof firstArg === 'object' && firstArg !== null && !Array.isArray(firstArg)) {
    opts = firstArg;
  } else {
    opts = { ...(secondArg || {}), recipientId: firstArg };
  }
  const {
    recipientId,
    userId,
    actorId = null,
    type = 'info',
    title,
    message,
    body,
    data = null,
    preferenceKey = null,
    sendPush = true,
    allowSelf = false,
  } = opts;
  const targetUserId = recipientId || userId;
  const notifMessage = message || body || title || '';
  try {
    if (!targetUserId) return null;
    // Self-suppress unless explicitly allowed (e.g. storefront inquiry tested by shop owner)
    if (!allowSelf && actorId != null && String(targetUserId) === String(actorId)) return null;

    // Resolve actor display name if not provided in title/message
    let actorName = null;
    if (actorId) {
      actorName = await resolveDisplayName(actorId);
    }

    const rawDataObj = parseNotificationDataObj(data);
    const rawChatId = rawDataObj.chatId ?? rawDataObj.chat_id ?? null;
    const parsedChatId = rawChatId != null && rawChatId !== '' ? Number(rawChatId) : null;
    const normalizedType = String(type || 'info').trim().toLowerCase();
    const isChatThread =
      parsedChatId != null &&
      Number.isInteger(parsedChatId) &&
      parsedChatId > 0 &&
      (rawDataObj.kind === 'chat_message' ||
        normalizedType === 'message' ||
        normalizedType === 'chat_message');

    let notification = null;
    let isUpdatedThread = false;
    let pushTitle = title;
    let pushBody = notifMessage;
    let finalData = {
      ...rawDataObj,
      actorId,
      actorName,
      ...(preferenceKey ? { preferenceKey } : {}),
    };

    if (isChatThread) {
      // Respect user's chat/community preference before upserting thread notification
      if (preferenceKey && preferenceColumns.has(preferenceKey)) {
        const prefRow = await NotificationPreference.findOne({
          where: { user_id: targetUserId, is_deleted: false },
          attributes: [preferenceKey],
        });
        if (prefRow && prefRow[preferenceKey] === false) {
          return null;
        }
      }

      const unreadChatRows = await Notification.findAll({
        where: {
          user_id: targetUserId,
          is_read: false,
          is_deleted: false,
          type: { [Op.in]: ['message', 'chat_message'] },
        },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        limit: 30,
      });
      const existingThread = unreadChatRows.find(
        (row) => Number(parseNotificationDataObj(row.data)?.chatId ?? parseNotificationDataObj(row.data)?.chat_id) === parsedChatId
      );

      const merged = mergeChatThreadNotificationPayload({
        existingData: existingThread?.data,
        existingTitle: existingThread?.title,
        existingMessage: existingThread?.message,
        incomingTitle: title,
        incomingMessage: notifMessage,
        incomingData: rawDataObj,
        chatId: parsedChatId,
        actorId,
        actorName,
        preferenceKey,
      });

      pushTitle = merged.title;
      pushBody = merged.message;
      finalData = merged.data;

      if (existingThread) {
        const now = new Date();
        await existingThread.update({
          title: merged.title,
          message: merged.message,
          data: merged.data,
          is_read: false,
          created_at: now,
          updated_by: actorId || targetUserId,
          updatedAt: now,
        });
        notification = existingThread;
        isUpdatedThread = true;
      } else {
        notification = await createNotification({
          user_id: targetUserId,
          title: merged.title,
          message: merged.message,
          type,
          is_read: false,
          created_by: actorId,
          data: merged.data,
        });
      }
    } else {
      notification = await createNotification({
        user_id: targetUserId,
        title,
        message: notifMessage,
        type,
        is_read: false,
        created_by: actorId,
        data: finalData,
      });
    }

    // Real-time socket emission to recipient's room
    try {
      const { getIO } = await import('../../socket.js');
      const io = getIO();
      if (io && notification) {
        const serialized = serializeNotification(notification);
        if (isUpdatedThread) {
          io.to(`user:${targetUserId}`).emit('notification:updated', serialized);
          io.to(`user_${targetUserId}`).emit('notification:updated', serialized);
        }
        io.to(`user:${targetUserId}`).emit('notification:new', serialized);
        io.to(`user_${targetUserId}`).emit('notification:new', serialized);
        io.to(`user:${targetUserId}`).emit('notification', serialized);
        io.to(`user_${targetUserId}`).emit('notification', serialized);
      }
    } catch (_) {}

    // FCM push: fire-and-forget after DB write succeeds
    if (sendPush && notification) {
      const collapseTag = isChatThread ? `chat_${parsedChatId}` : undefined;
      const pushData = {
        type,
        ...finalData,
        ...(isChatThread
          ? {
              type: 'chat_message',
              kind: 'chat_message',
              chatId: String(parsedChatId),
              messageCount: String(finalData.messageCount || 1),
              recentMessages: JSON.stringify(finalData.recentMessages || [notifMessage]),
            }
          : {}),
        actorId: String(actorId ?? ''),
      };
      sendToUser({
        userId: targetUserId,
        title: pushTitle,
        body: pushBody,
        data: pushData,
        ...(collapseTag
          ? {
              android: {
                collapseKey: collapseTag,
                notification: {
                  tag: collapseTag,
                  channelId: 'chat_messages_channel',
                },
              },
              apns: {
                headers: { 'apns-collapse-id': collapseTag },
                aps: { 'thread-id': collapseTag },
              },
            }
          : {}),
      }).catch((err) => {
        logger.warn('emitNotification', 'fcm_push_failed', {
          recipientId: targetUserId,
          type,
          error: err?.message || err,
        });
      });
    }

    return notification;
  } catch (err) {
    logger.error('emitNotification', 'failed', { recipientId: targetUserId, type, error: err?.message || err });
    return null;
  }
};

export const getAllNotifications = async () => {
  return await Notification.findAll({
    where: { is_deleted: false },
    include: [
      { model: User, as: 'user', attributes: ['userId', 'userName', 'profile_image'] }
    ]
  });
};

export const getNotificationById = async (id) => {
  return await Notification.findOne({
    where: { id, is_deleted: false },
    include: [
      { model: User, as: 'user', attributes: ['userId', 'userName', 'profile_image'] }
    ]
  });
};

export const updateNotification = async (
  id,
  updateData,
  { userId = null, ownerOnly = false } = {}
) => {
  const where = { id, is_deleted: false };
  if (ownerOnly && userId != null) {
    where.user_id = userId;
  }
  const notification = await Notification.findOne({ where });
  if (!notification) return null;

  const allowed = {};
  if (updateData.title !== undefined) allowed.title = String(updateData.title).trim();
  if (updateData.message !== undefined) allowed.message = String(updateData.message).trim();
  if (updateData.type !== undefined) allowed.type = String(updateData.type).trim();
  if (updateData.is_read !== undefined) allowed.is_read = Boolean(updateData.is_read);
  if (updateData.data !== undefined) allowed.data = updateData.data;
  if (userId != null) allowed.updated_by = userId;
  allowed.updatedAt = new Date();

  await notification.update(allowed);
  return serializeNotification(notification);
};

/**
 * Soft-delete a notification. Ownership enforced: only the notification's
 * owner (user_id) may delete it. Admins bypass via ownerOnly=false.
 */
export const softDeleteNotification = async (id, userId, deletedRemarks, updated_by, ownerOnly = true) => {
  const where = { id, is_deleted: false };
  if (ownerOnly) where.user_id = userId; // ownership guard
  const notification = await Notification.findOne({ where });
  if (!notification) return null;
  return await notification.update({
    is_deleted: true,
    deletedRemarks,
    updated_by,
    updatedAt: new Date(),
  });
};

/**
 * Bulk soft-delete. Ownership enforced: only deletes notifications belonging
 * to the caller (userId). Returns { count } so frontend can confirm.
 */
export const bulkSoftDeleteNotifications = async (ids, userId, deletedRemarks, updated_by) => {
  const [affected] = await Notification.update(
    { is_deleted: true, deletedRemarks, updated_by, updatedAt: new Date() },
    { where: { id: ids, user_id: userId, is_deleted: false } } // ownership guard
  );
  return { count: affected };
};

// ── Broadcast ─────────────────────────────────────────────────────────────────

export const sendBroadcastNotification = async (title, message, created_by) => {
  const users = await User.findAll({ where: { is_active: 1, is_deleted: 0 }, attributes: ['userId'] });
  if (!users || users.length === 0) return 0;

  const disabledRows = await NotificationPreference.findAll({
    where: { society_announcements: false, is_deleted: false },
    attributes: ['user_id'],
  });
  const disabled = new Set(disabledRows.map((row) => String(row.user_id)));
  const notifications = users
    .filter((user) => !disabled.has(String(user.userId)))
    .map(user => ({
      user_id: user.userId,
      title,
      message,
      type: 'alert',
      is_read: false,
      created_by: created_by || 1,
    }));

  if (notifications.length === 0) return 0;
  await Notification.bulkCreate(notifications);

  // FCM broadcast — fire-and-forget per user (non-blocking)
  for (const n of notifications) {
    sendToUser({ userId: n.user_id, title, body: message, data: { type: 'alert' } })
      .catch((err) => logger.warn('Broadcast', 'fcm_failed', { userId: n.user_id, error: err?.message }));
  }

  return notifications.length;
};

// ── Email ─────────────────────────────────────────────────────────────────────

// Import EmailNotification model here to avoid circular dependency early load issues
import EmailNotification from './email_notification.model.js';

export const createEmailNotification = async (emailData) => {
  const preference = preferenceColumns.has(emailData.preferenceKey)
    ? emailData.preferenceKey
    : null;
  if (preference && emailData.user_id) {
    const row = await NotificationPreference.findOne({
      where: { user_id: emailData.user_id, is_deleted: false },
      attributes: [preference],
    });
    if (row && row[preference] === false) return null;
  }
  const { preferenceKey, ...persistedData } = emailData;
  return await EmailNotification.create(persistedData);
};

export const getAllEmailNotifications = async () => {
  return await EmailNotification.findAll({
    where: { is_deleted: false },
    include: [
      { model: User, as: 'user', attributes: ['userId', 'userName', 'email', 'profile_image'] }
    ]
  });
};
