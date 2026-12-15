import test from 'node:test';
import assert from 'node:assert/strict';
import Notification from '../src/modules/notification/notification.model.js';
import NotificationPreference from '../src/modules/profile/notification_preference.model.js';
import UserProfile from '../src/modules/userProfile/userProfile.model.js';
import {
  matchesNotificationScope,
  mergeChatThreadNotificationPayload,
  emitNotification,
  markChatNotificationsAsRead,
} from '../src/modules/notification/notification.service.js';
import OutboxEvent from '../src/modules/outbox/outbox_event.model.js';
import Community from '../src/modules/community/community.model.js';
import { processEvent, processorDeps } from '../src/modules/outbox/outbox.processor.js';
import { OUTBOX_EVENT_TYPES, OUTBOX_STATUS } from '../src/modules/outbox/outbox.events.js';

// ─────────────────────────────────────────────────────────────────────────────
// 1. Strict Role-Wise Notification Isolation
// ─────────────────────────────────────────────────────────────────────────────
test('matchesNotificationScope isolates Resident vs SocietyAdmin vs Provider vs Business', () => {
  const providerListingLegacy = {
    type: 'info',
    title: 'Service Listing Published',
    message: 'Your service "Smart Home Wiring Services" is now live on the marketplace.',
    data: { serviceId: 91, status: 'approved' },
  };
  const providerListingTagged = {
    type: 'service_listing',
    title: 'Service Listing Published',
    message: 'Your service is live.',
    data: { serviceId: 92, providerId: 12, isProvider: true, profileRole: 'provider' },
  };
  const providerReview = {
    type: 'service_review',
    title: 'New Service Review Received',
    message: '5-star review',
    data: { reviewId: 10, providerId: 12, isProvider: true, profileRole: 'provider' },
  };
  const societyAdminComplaint = {
    type: 'info',
    title: 'New Complaint Raised',
    message: 'New complaint #125 raised: "water" (lift)',
    data: { complaintId: 125, societyId: 5, targetRole: 'society_admin' },
  };
  const societyAdminComplaintLegacy = {
    type: 'info',
    title: 'New Complaint Raised',
    message: 'New complaint #126 raised',
    data: { complaintId: 126, societyId: 5 },
  };
  const residentComplaintUpdate = {
    type: 'info',
    title: 'Complaint Resolved',
    message: 'Your complaint was resolved',
    data: { complaintId: 125, societyId: 5, profileRole: 'resident', targetRole: 'resident' },
  };
  const residentOrderUpdate = {
    type: 'customer_order_update',
    title: 'Order Delivered / Completed',
    message: 'Your order #SG-10 is delivered',
    data: { profileRole: 'resident', targetRole: 'resident', businessId: 40, orderId: '10' },
  };
  const businessOrderNew = {
    type: 'business_order',
    title: 'New Order Received',
    message: 'Order #SG-10 received',
    data: { profileRole: 'business', targetRole: 'business', businessId: 40, orderId: '10' },
  };
  const guardAlert = {
    type: 'society_guard',
    title: 'Security Desk Access Granted',
    message: 'Gate duty active',
    data: { societyId: 5, targetRole: 'guard' },
  };
  const workerTask = {
    type: 'info',
    title: 'Task Assigned to You',
    message: 'Plumbing repair assigned',
    data: { complaintId: 125, societyId: 5, targetRole: 'worker' },
  };

  // Resident scope must block provider, business, society-admin-only, guard, and worker items
  assert.equal(matchesNotificationScope(providerListingLegacy, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(providerListingTagged, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(providerReview, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(societyAdminComplaint, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(societyAdminComplaintLegacy, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(businessOrderNew, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(guardAlert, { scope: 'resident' }), false);
  assert.equal(matchesNotificationScope(workerTask, { scope: 'resident' }), false);

  // Resident scope keeps customer orders & resident complaint updates
  assert.equal(matchesNotificationScope(residentComplaintUpdate, { scope: 'resident' }), true);
  assert.equal(matchesNotificationScope(residentOrderUpdate, { scope: 'resident' }), true);

  // Society Admin sees resident + society_admin notifications, still isolated from provider/business/guard
  assert.equal(matchesNotificationScope(societyAdminComplaint, { scope: 'society_admin' }), true);
  assert.equal(matchesNotificationScope(residentComplaintUpdate, { scope: 'society_admin' }), true);
  assert.equal(matchesNotificationScope(providerListingTagged, { scope: 'society_admin' }), false);
  assert.equal(matchesNotificationScope(businessOrderNew, { scope: 'society_admin' }), false);

  // Provider sees service listing/reviews, blocked from business & resident order updates
  assert.equal(matchesNotificationScope(providerListingTagged, { scope: 'provider', providerId: 12 }), true);
  assert.equal(matchesNotificationScope(providerReview, { scope: 'provider', providerId: 12 }), true);
  assert.equal(matchesNotificationScope(businessOrderNew, { scope: 'provider', providerId: 12 }), false);

  // Business sees business orders, blocked from provider & customer order updates
  assert.equal(matchesNotificationScope(businessOrderNew, { scope: 'business', businessId: 40 }), true);
  assert.equal(matchesNotificationScope(residentOrderUpdate, { scope: 'business', businessId: 40 }), false);
  assert.equal(matchesNotificationScope(providerListingTagged, { scope: 'business', businessId: 40 }), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. WhatsApp-Style Chat Thread Grouping & Read Clearing
// ─────────────────────────────────────────────────────────────────────────────
test('mergeChatThreadNotificationPayload collapses repeated messages from same sender/chat', () => {
  const first = mergeChatThreadNotificationPayload({
    incomingTitle: 'pooja sharma',
    incomingMessage: 'Hello sir',
    incomingData: { messageId: 1 },
    chatId: 88,
    actorId: 15,
    actorName: 'pooja sharma',
    preferenceKey: 'community_chat',
  });
  assert.equal(first.messageCount, 1);
  assert.equal(first.message, 'Hello sir');
  assert.deepEqual(first.recentMessages, ['Hello sir']);

  const second = mergeChatThreadNotificationPayload({
    existingData: first.data,
    existingTitle: first.title,
    existingMessage: first.message,
    incomingTitle: 'pooja sharma',
    incomingMessage: 'Sent an attachment',
    incomingData: { messageId: 2 },
    chatId: 88,
    actorId: 15,
    actorName: 'pooja sharma',
  });
  assert.equal(second.messageCount, 2);
  assert.equal(second.message, '2 new messages • Sent an attachment');
  assert.deepEqual(second.recentMessages, ['Hello sir', 'Sent an attachment']);

  // Duplicate delivery for same messageId must be idempotent
  const duplicate = mergeChatThreadNotificationPayload({
    existingData: second.data,
    existingTitle: second.title,
    existingMessage: second.message,
    incomingTitle: 'pooja sharma',
    incomingMessage: 'Sent an attachment',
    incomingData: { messageId: 2 },
    chatId: 88,
  });
  assert.equal(duplicate.messageCount, 2);

  const third = mergeChatThreadNotificationPayload({
    existingData: second.data,
    existingTitle: second.title,
    existingMessage: second.message,
    incomingTitle: 'pooja sharma',
    incomingMessage: 'Saumya.bca2005@gmai.com',
    incomingData: { messageId: 3 },
    chatId: 88,
  });
  assert.equal(third.messageCount, 3);
  assert.deepEqual(third.recentMessages, [
    'Hello sir',
    'Sent an attachment',
    'Saumya.bca2005@gmai.com',
  ]);
});

test('emitNotification updates existing unread chat thread row instead of inserting duplicate rows', async (t) => {
  const dbRows = [];
  let updateCount = 0;

  t.mock.method(UserProfile, 'findOne', async () => ({ fullName: 'pooja sharma' }));
  t.mock.method(NotificationPreference, 'findOne', async () => null);
  t.mock.method(Notification, 'findAll', async () => dbRows.filter((r) => !r.is_read && !r.is_deleted));
  t.mock.method(Notification, 'create', async (payload) => {
    const row = {
      id: 700 + dbRows.length,
      ...payload,
      created_at: new Date(),
      update: async function update(patch) {
        updateCount += 1;
        Object.assign(this, patch);
        return this;
      },
    };
    dbRows.push(row);
    return row;
  });

  await emitNotification({
    recipientId: 50,
    actorId: 15,
    type: 'message',
    title: 'pooja sharma',
    message: 'Hello sir',
    data: { kind: 'chat_message', chatId: 901, messageId: 10 },
    preferenceKey: 'community_chat',
    sendPush: false,
  });
  assert.equal(dbRows.length, 1);

  await emitNotification({
    recipientId: 50,
    actorId: 15,
    type: 'message',
    title: 'pooja sharma',
    message: 'Saumya.bca2005@gmai.com',
    data: { kind: 'chat_message', chatId: 901, messageId: 11 },
    preferenceKey: 'community_chat',
    sendPush: false,
  });

  // Still only ONE unread row for chatId 901, updated in-place!
  assert.equal(dbRows.length, 1);
  assert.equal(updateCount, 1);
  assert.equal(dbRows[0].data.messageCount, 2);
  assert.deepEqual(dbRows[0].data.recentMessages, ['Hello sir', 'Saumya.bca2005@gmai.com']);

  // A different chatId creates a separate conversation row
  await emitNotification({
    recipientId: 50,
    actorId: 22,
    type: 'message',
    title: 'Kumar Adarsh',
    message: 'Hii',
    data: { kind: 'chat_message', chatId: 902, messageId: 12 },
    preferenceKey: 'community_chat',
    sendPush: false,
  });
  assert.equal(dbRows.length, 2);

  // Reading chat 901 marks only chat 901 notifications as read
  let updatedWhere = null;
  t.mock.method(Notification, 'update', async (_vals, opts) => {
    updatedWhere = opts.where;
    return [1];
  });
  const cleared = await markChatNotificationsAsRead(50, 901);
  assert.equal(cleared, 1);
  assert.ok(updatedWhere);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Outbox Domain Handlers Cover Events, Community Polls & Society Alerts
// ─────────────────────────────────────────────────────────────────────────────
test('Outbox processor dispatches notifications for Community Polls, Events, Event Invites & Society Alerts', async (t) => {
  const emitted = [];
  const prevDeps = { ...processorDeps };

  processorDeps.emitNotification = async (opts) => {
    emitted.push(opts);
    return { id: emitted.length };
  };
  processorDeps.findCommunityMembers = async () => [{ user_id: 201 }, { user_id: 202 }];
  processorDeps.findSocietyMembers = async () => [{ user_id: 301 }, { user_id: 302 }];
  processorDeps.findEventParticipants = async () => [{ user_id: 401 }];
  processorDeps.findEventById = async () => ({ id: 55, title: 'Holi Meetup', created_by: 999 });

  t.mock.method(Community, 'findOne', async () => ({ communityId: 8, communityName: 'Block B' }));

  const makeRow = (id, event_type, payload) => {
    const row = {
      id,
      event_type,
      aggregate_type: 'test',
      aggregate_id: String(id),
      payload,
      status: OUTBOX_STATUS.PENDING,
      attempts: 0,
      save: async function save() { return this; },
    };
    return row;
  };

  try {
    const rows = [
      makeRow(1, OUTBOX_EVENT_TYPES.COMMUNITY_POLL_CREATED, { communityId: 8, pollId: 12, question: 'Gate timings?', userId: 1 }),
      makeRow(2, OUTBOX_EVENT_TYPES.EVENT_INVITATION_RECEIVED, { invitationId: 33, eventId: 55, eventTitle: 'Holi Meetup', inviterId: 999, inviterName: 'Admin', inviteeId: 501 }),
      makeRow(3, OUTBOX_EVENT_TYPES.EVENT_CREATED, { eventId: 55, title: 'Holi Meetup', community_id: 8, creatorId: 999 }),
      makeRow(4, OUTBOX_EVENT_TYPES.EVENT_CANCELLED, { eventId: 55, title: 'Holi Meetup', reason: 'Rain', cancelledBy: 999 }),
      makeRow(5, OUTBOX_EVENT_TYPES.EVENT_RSVP_CHANGED, { eventId: 55, userId: 401, newStatus: 'going', going_count: 1, interested_count: 0, declined_count: 0 }),
      makeRow(6, OUTBOX_EVENT_TYPES.SOCIETY_EMERGENCY_ALERT, { societyId: 3, title: 'Water Shutdown', message: 'Maintenance today', severity: 'high', triggeredBy: 1 }),
    ];

    for (const r of rows) {
      t.mock.method(OutboxEvent, 'findByPk', async () => r);
      const res = await processEvent(r, {});
      assert.equal(res.ok, true, `Failed processing ${r.event_type}: ${res.reason || res.error}`);
    }

    assert.ok(emitted.some((n) => n.type === 'community_poll' && n.message === 'Gate timings?'));
    assert.ok(emitted.some((n) => n.type === 'event_invitation' && n.recipientId === 501));
    assert.ok(emitted.some((n) => n.type === 'event' && n.title === 'New Event Scheduled'));
    assert.ok(emitted.some((n) => n.type === 'event' && n.title === 'Event Cancelled' && n.recipientId === 401));
    assert.ok(emitted.some((n) => n.type === 'event' && n.title === 'New Event RSVP' && n.recipientId === 999));
    assert.ok(emitted.some((n) => n.type === 'emergency' && n.recipientId === 301));
  } finally {
    Object.assign(processorDeps, prevDeps);
  }
});
