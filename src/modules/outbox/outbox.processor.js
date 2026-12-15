/**
 * Outbox Processor - Enterprise Hardened
 * ─────────────────────────────────────────────────────────────────────────────
 * Routes outbox events to their handlers.
 * Supports Chat, Feed/Post, Community, and Event aggregate domain events.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { logger } from '../../utils/logger.js';
import OutboxEvent from './outbox_event.model.js';
import * as outboxService from './outbox.service.js';
import { OUTBOX_STATUS, OUTBOX_EVENT_TYPES } from './outbox.events.js';
import { emitNotification } from '../notification/notification.service.js';
import Community from '../community/community.model.js';
import CommunityMember from '../communityMember/communityMember.model.js';
import Event from '../event/event.model.js';
import EventParticipant from '../event_participant/event_participant.model.js';
import SocietyMember from '../society_member/society_member.model.js';
import SocietyProfile from '../society_profile/society_profile.model.js';
import { dispatchDocumentNotification } from '../society_document/society_document_notification.service.js';

export const processorDeps = {
  loadOutboxEvent: (id) => OutboxEvent.findByPk(id),
  markProcessing: (...args) => outboxService.markProcessing(...args),
  markPublished: (...args) => outboxService.markPublished(...args),
  markFailed: (...args) => outboxService.markFailed(...args),
  emitNotification: (...args) => emitNotification(...args),
  findEventById: (eventId) =>
    Event.findOne({ where: { id: eventId, is_deleted: false }, attributes: ['id', 'title', 'created_by', 'community_id', 'society_id'] }),
  findEventParticipants: (eventId, statuses = ['going', 'interested']) =>
    EventParticipant.findAll({
      where: { event_id: eventId, status: statuses, is_deleted: false, is_active: true },
      attributes: ['user_id', 'status'],
    }),
  findCommunityMembers: (communityId, roles = null) =>
    CommunityMember.findAll({
      where: {
        community_id: communityId,
        status: 'active',
        is_deleted: false,
        ...(roles ? { role: roles } : {}),
      },
      attributes: ['user_id', 'role'],
    }),
  findSocietyMembers: (societyId) =>
    SocietyMember.findAll({
      where: { society_id: societyId, status: 'active', is_deleted: false },
      attributes: ['user_id', 'role'],
    }),
  handleMessageCreatedPush: async (context, payload) => {
    const dispatchChatPush = context.dispatchChatPush;
    if (typeof dispatchChatPush === 'function') {
      await dispatchChatPush(payload);
    }
  },
};

/**
 * message.created: broadcast to chat room and dispatch push notifications.
 */
const handleMessageCreated = async (event, context = {}) => {
  const { messageId, chatId, senderId, senderName, content, messageType } = event.payload || {};

  const io = context.io;
  if (io && chatId) {
    const outboxMessagePayload = {
      id: messageId,
      messageId,
      chat_id: chatId,
      chatId,
      sender_id: senderId,
      senderId,
      senderName,
      message: content,
      content,
      message_type: messageType,
      messageType,
      created_at: event.created_at,
      createdAt: event.created_at,
    };
    io.to(`chat:${chatId}`).emit('chat:message', outboxMessagePayload);
    try {
      const ChatParticipant = (await import('../chat_participant/chat_participant.model.js')).default;
      const participants = await ChatParticipant.findAll({
        where: { chat_id: chatId, is_deleted: false },
        attributes: ['user_id'],
      });
      const userRooms = [];
      for (const p of participants) {
        if (Number(p.user_id) !== Number(senderId)) {
          userRooms.push(`user:${p.user_id}`, `user_${p.user_id}`);
        }
      }
      if (userRooms.length > 0) {
        io.to(userRooms).emit('chat:message', outboxMessagePayload);
      }
    } catch (_) {}
    logger.debug('OUTBOX', 'socket_broadcast_emitted', { chatId, messageId });
  }

  await processorDeps.handleMessageCreatedPush(context, {
    chatId,
    messageId,
    senderId,
    senderName,
    content,
    messageType,
  });
};

/**
 * post.liked: Send in-app notification to post author (if liker != author).
 */
const handlePostLiked = async (event) => {
  const { postId, actorId, authorId } = event.payload || {};
  if (!authorId || Number(actorId) === Number(authorId)) return;

  await processorDeps.emitNotification({
    recipientId: authorId,
    actorId,
    type: 'like',
    title: 'New Like',
    message: 'liked your post.',
    data: { postId, target: 'post' },
    preferenceKey: 'post_likes',
  });
};

/**
 * post.unliked: No notification required.
 */
const handlePostUnliked = async (event) => {
  logger.info('OUTBOX', 'post_unliked_event_processed', { eventId: event.id });
};

/**
 * post.commented: Log the event. Notification sent inline in addComment().
 */
const handlePostCommented = async (event) => {
  const { postId, commentId, userId } = event.payload || {};
  logger.info('OUTBOX', 'post_commented_event_processed', { postId, commentId, userId, eventId: event.id });
};

/**
 * post.created: Log for audit trail.
 */
const handlePostCreated = async (event) => {
  const { postId, authorId, visibility } = event.payload || {};
  logger.info('OUTBOX', 'post_created_event_processed', { postId, authorId, visibility, eventId: event.id });
};

/**
 * post.deleted: Log for audit trail.
 */
const handlePostDeleted = async (event) => {
  const { postId, authorId } = event.payload || {};
  logger.info('OUTBOX', 'post_deleted_event_processed', { postId, authorId, eventId: event.id });
};

/**
 * post.shared: Log for audit trail.
 */
const handlePostShared = async (event) => {
  const { postId, userId } = event.payload || {};
  logger.info('OUTBOX', 'post_shared_event_processed', { postId, userId, eventId: event.id });
};

const handleCommunityEvent = async (event) => {
  const payload = event.payload || {};
  const communityId = payload.communityId;
  const community = communityId
    ? await Community.findOne({ where: { communityId, is_deleted: false }, attributes: ['communityId', 'communityName'] })
    : null;
  const targetId = payload.userId ?? payload.targetUserId;
  const deepLinkData = { communityId: Number(communityId), target: 'community' };

  if (event.event_type === OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_REQUEST) {
    const admins = await processorDeps.findCommunityMembers(communityId, ['admin', 'moderator']);
    await Promise.all(admins.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: targetId,
      type: 'info',
      title: 'New community join request',
      message: `A user requested to join ${community?.communityName || 'your community'}.`,
      data: { ...deepLinkData, requestId: payload.requestId, section: 'join-requests' },
      preferenceKey: 'community_chat',
    })));
  } else if (event.event_type === OUTBOX_EVENT_TYPES.COMMUNITY_ANNOUNCEMENT) {
    const members = await processorDeps.findCommunityMembers(communityId);
    await Promise.all(members.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: payload.userId ?? payload.createdBy,
      type: 'alert',
      title: payload.title || `Announcement in ${community?.communityName || 'community'}`,
      message: payload.message || 'A new community announcement was posted.',
      data: { ...deepLinkData, announcementId: payload.announcementId, section: 'announcements' },
      preferenceKey: 'community_chat',
    })));
  } else if (event.event_type === OUTBOX_EVENT_TYPES.COMMUNITY_POLL_CREATED) {
    const members = await processorDeps.findCommunityMembers(communityId);
    await Promise.all(members.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: payload.userId ?? payload.createdBy,
      type: 'community_poll',
      title: `New Poll in ${community?.communityName || 'Community'}`,
      message: payload.question || 'A new community poll is open for voting.',
      data: { ...deepLinkData, pollId: payload.pollId, section: 'polls' },
      preferenceKey: 'community_chat',
    })));
  } else if (event.event_type === OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_JOINED) {
    const admins = await processorDeps.findCommunityMembers(communityId, ['admin', 'moderator']);
    await Promise.all(admins.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: targetId,
      type: 'community',
      title: community?.communityName || 'New Community Member',
      message: `A new member joined ${community?.communityName || 'your community'}.`,
      data: { ...deepLinkData, section: 'members' },
      preferenceKey: 'community_chat',
    })));
  } else if (targetId) {
    const messages = {
      [OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_APPROVED]: 'Your community join request was approved.',
      [OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_REJECTED]: 'Your community join request was declined.',
      [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_REMOVED]: 'You were removed from the community.',
      [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_BANNED]: 'You were banned from the community.',
      [OUTBOX_EVENT_TYPES.COMMUNITY_ROLE_CHANGED]: `Your community role changed to ${payload.newRole}.`,
      [OUTBOX_EVENT_TYPES.COMMUNITY_INVITED]: `You were invited to ${community?.communityName || 'a community'}.`,
    };
    if (messages[event.event_type]) {
      await processorDeps.emitNotification({
        recipientId: targetId,
        actorId: payload.actorUserId,
        type: 'info',
        title: community?.communityName || 'Community update',
        message: messages[event.event_type],
        data: {
          ...deepLinkData,
          ...(payload.invitationId ? { invitationId: Number(payload.invitationId) } : {}),
        },
        preferenceKey: 'community_chat',
      });
    }
  }
  logger.info('OUTBOX', 'community_event_processed', { eventId: event.id, eventType: event.event_type, communityId });
};

// ── Event Domain Handlers ────────────────────────────────────────
const handleEventCreated = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { eventId, community_id, society_id, title, creatorId } = payload;
  logger.info('OUTBOX', 'event_created_processed', { eventId, community_id, society_id, title });

  const io = context.io;
  if (io) {
    if (community_id) {
      io.to(`community:${community_id}`).emit('event:created', payload);
    } else {
      io.emit('event:created', payload);
    }
  }

  try {
    const recipientSet = new Set();
    if (community_id) {
      const members = await processorDeps.findCommunityMembers(community_id);
      for (const m of members) recipientSet.add(Number(m.user_id));
    }
    if (society_id) {
      const socMembers = await processorDeps.findSocietyMembers(society_id);
      for (const m of socMembers) recipientSet.add(Number(m.user_id));
    }
    await Promise.all([...recipientSet].map((uid) => processorDeps.emitNotification({
      recipientId: uid,
      actorId: creatorId || null,
      type: 'event',
      title: 'New Event Scheduled',
      message: title ? `"${title}" is coming up. Tap to view details & RSVP.` : 'A new neighborhood event was created.',
      data: {
        target: 'event',
        eventId: Number(eventId),
        ...(community_id ? { communityId: Number(community_id) } : {}),
        ...(society_id ? { societyId: Number(society_id) } : {}),
        profileRole: 'resident',
      },
      preferenceKey: 'event_reminders',
    })));
  } catch (err) {
    logger.warn('OUTBOX', 'event_created_notif_failed', { eventId, error: err?.message });
  }
};

const handleEventUpdated = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { eventId, community_id, updatedBy, title } = payload;
  logger.info('OUTBOX', 'event_updated_processed', { eventId, community_id });

  const io = context.io;
  if (io) {
    io.to(`event:${eventId}`).emit('event:updated', payload);
    if (community_id) io.to(`community:${community_id}`).emit('event:updated', payload);
  }

  try {
    const participants = await processorDeps.findEventParticipants(eventId, ['going', 'interested']);
    const evt = title ? { title } : await processorDeps.findEventById(eventId);
    const eventTitle = title || evt?.title || 'an event';
    await Promise.all(participants.map((p) => processorDeps.emitNotification({
      recipientId: p.user_id,
      actorId: updatedBy || null,
      type: 'event',
      title: 'Event Details Updated',
      message: `"${eventTitle}" has been updated by the organizer.`,
      data: { target: 'event', eventId: Number(eventId), profileRole: 'resident' },
      preferenceKey: 'event_reminders',
    })));
  } catch (err) {
    logger.warn('OUTBOX', 'event_updated_notif_failed', { eventId, error: err?.message });
  }
};

const handleEventCancelled = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { eventId, community_id, reason, cancelledBy, title } = payload;
  logger.info('OUTBOX', 'event_cancelled_processed', { eventId, community_id, reason });

  const io = context.io;
  if (io) {
    io.to(`event:${eventId}`).emit('event:cancelled', payload);
    if (community_id) io.to(`community:${community_id}`).emit('event:cancelled', payload);
  }

  try {
    const participants = await processorDeps.findEventParticipants(eventId, ['going', 'interested', 'invited']);
    const evt = title ? { title } : await processorDeps.findEventById(eventId);
    const eventTitle = title || evt?.title || 'Event';
    await Promise.all(participants.map((p) => processorDeps.emitNotification({
      recipientId: p.user_id,
      actorId: cancelledBy || null,
      type: 'event',
      title: 'Event Cancelled',
      message: `"${eventTitle}" has been cancelled.${reason ? ` Reason: ${reason}` : ''}`,
      data: { target: 'event', eventId: Number(eventId), status: 'cancelled', profileRole: 'resident' },
      preferenceKey: 'event_reminders',
    })));
  } catch (err) {
    logger.warn('OUTBOX', 'event_cancelled_notif_failed', { eventId, error: err?.message });
  }
};

const handleEventDeleted = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { eventId, community_id } = payload;
  logger.info('OUTBOX', 'event_deleted_processed', { eventId, community_id });

  const io = context.io;
  if (io) {
    io.to(`event:${eventId}`).emit('event:deleted', payload);
    if (community_id) io.to(`community:${community_id}`).emit('event:deleted', payload);
  }
};

const handleEventRsvpChanged = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { eventId, userId, newStatus, going_count, interested_count, declined_count, creatorId, title } = payload;
  logger.info('OUTBOX', 'event_rsvp_changed_processed', { eventId, userId, newStatus, going_count });

  const io = context.io;
  if (io) {
    io.to(`event:${eventId}`).emit('event:rsvp_updated', payload);
    io.to(`event:${eventId}`).emit('event:participant_count_updated', {
      eventId,
      going_count,
      interested_count,
      declined_count,
    });
  }

  try {
    if (['going', 'interested'].includes(String(newStatus || '').toLowerCase())) {
      const evt = (creatorId && title) ? { created_by: creatorId, title } : await processorDeps.findEventById(eventId);
      const hostId = creatorId || evt?.created_by;
      if (hostId && Number(hostId) !== Number(userId)) {
        await processorDeps.emitNotification({
          recipientId: hostId,
          actorId: userId,
          type: 'event',
          title: 'New Event RSVP',
          message: `Someone marked "${newStatus}" for "${title || evt?.title || 'your event'}".`,
          data: { target: 'event', eventId: Number(eventId), status: newStatus, profileRole: 'resident' },
          preferenceKey: 'event_reminders',
        });
      }
    }
  } catch (err) {
    logger.warn('OUTBOX', 'event_rsvp_notif_failed', { eventId, error: err?.message });
  }
};

const handleEventInvitationReceived = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { invitationId, eventId, eventTitle, inviterId, inviterName, inviteeId } = payload;
  if (!inviteeId) return;

  const io = context.io;
  if (io) {
    io.to(`user:${inviteeId}`).emit('event:invitation_received', payload);
    io.to(`user_${inviteeId}`).emit('event:invitation_received', payload);
  }

  await processorDeps.emitNotification({
    recipientId: inviteeId,
    actorId: inviterId || null,
    type: 'event_invitation',
    title: 'Event Invitation',
    message: `${inviterName || 'A member'} invited you to "${eventTitle || 'an event'}".`,
    data: {
      target: 'event_invitation',
      eventId: Number(eventId),
      invitationId: Number(invitationId),
      profileRole: 'resident',
    },
    preferenceKey: 'event_reminders',
  });
};

const handleEventInvitationResponse = async (outboxEvent, context = {}) => {
  const payload = outboxEvent.payload || {};
  const { invitationId, eventId, eventTitle, inviterId, inviteeId, status } = payload;
  if (!inviterId) return;

  const accepted = String(status || '').toLowerCase() === 'accepted';
  const io = context.io;
  if (io) {
    io.to(`user:${inviterId}`).emit('event:invitation_responded', payload);
    io.to(`user_${inviterId}`).emit('event:invitation_responded', payload);
  }

  await processorDeps.emitNotification({
    recipientId: inviterId,
    actorId: inviteeId || null,
    type: 'event',
    title: accepted ? 'Event Invite Accepted' : 'Event Invite Declined',
    message: accepted
      ? `Your invitation to "${eventTitle || 'your event'}" was accepted!`
      : `Your invitation to "${eventTitle || 'your event'}" was declined.`,
    data: {
      target: 'event',
      eventId: Number(eventId),
      invitationId: Number(invitationId),
      status,
      profileRole: 'resident',
    },
    preferenceKey: 'event_reminders',
  });
};

const handleEventReminderRequired = async (outboxEvent) => {
  const payload = outboxEvent.payload || {};
  logger.info('OUTBOX', 'event_reminder_dispatched', { payload });
};


// ── Society Domain Handler ───────────────────────────────────────
const handleSocietyEvent = async (event, context = {}) => {
  const payload = event.payload || {};
  const societyId = payload.societyId;
  const io = context.io;

  if (io && societyId) {
    io.to(`society:${societyId}`).emit(event.event_type, payload);
  }

  // 1a. Visitor Created / Pre-approved
  if (event.event_type === 'society.visitor_created' && societyId) {
    if (io) {
      io.to(`society:${societyId}`).emit('society:visitor_created', payload);
      if (payload.hostUserId) {
        io.to(`user:${payload.hostUserId}`).emit('society:visitor_created', payload);
      }
    }
  }

  // 1b. Visitor Arrived -> Notify Host Resident
  if (event.event_type === 'society.visitor_arrived' && payload.hostUserId) {
    if (io) {
      io.to(`user:${payload.hostUserId}`).emit('society:visitor_arrived', payload);
    }
    await processorDeps.emitNotification({
      recipientId: payload.hostUserId,
      actorId: payload.updatedBy,
      type: 'alert',
      title: 'Visitor at Gate',
      message: `${payload.visitorName || 'A visitor'} has arrived at the gate for flat ${payload.flatNo || ''}.`,
      data: { societyId: Number(societyId), visitorId: payload.visitorId, target: 'society_visitor', targetRole: 'resident' },
      preferenceKey: 'visitor_alerts',
    });
  }

  // 2. Announcement Created -> Notify Society Members
  if (event.event_type === 'society.announcement_created') {
    const members = await processorDeps.findSocietyMembers(societyId);
    await Promise.all(members.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: payload.createdBy,
      type: 'alert',
      title: payload.title || 'New Society Announcement',
      message: payload.message || 'A new circular has been published.',
      data: { societyId: Number(societyId), announcementId: payload.announcementId, target: 'society_announcement' },
      preferenceKey: 'society_announcements',
    })));
  }

  // 3. Complaint Status Changed -> Notify Creator Resident
  if (event.event_type === 'society.complaint_status_changed' && payload.creatorUserId) {
    if (io) {
      io.to(`user:${payload.creatorUserId}`).emit('society:complaint_updated', payload);
    }
    await processorDeps.emitNotification({
      recipientId: payload.creatorUserId,
      actorId: payload.updatedBy,
      type: 'info',
      title: 'Complaint Status Updated',
      message: `Your complaint #${payload.complaintId} status changed to ${payload.status}.`,
      data: { societyId: Number(societyId), complaintId: payload.complaintId, target: 'society_complaint', profileRole: 'resident', targetRole: 'resident' },
      preferenceKey: 'complaint_updates',
    });
  }

  // 3b. Complaint Assigned -> Notify Assignee and Resident
  if (event.event_type === 'society.complaint_assigned' || event.event_type === OUTBOX_EVENT_TYPES.SOCIETY_COMPLAINT_ASSIGNED) {
    if (payload.assignedTo) {
      if (io) io.to(`user:${payload.assignedTo}`).emit('society:complaint_assigned', payload);
      await processorDeps.emitNotification({
        recipientId: payload.assignedTo,
        actorId: payload.assignedBy,
        type: 'info',
        title: 'New Complaint Assigned',
        message: `You have been assigned complaint #CMP-${String(payload.complaintId).padStart(4, '0')}.`,
        data: { societyId: Number(societyId), complaintId: payload.complaintId, target: 'society_complaint', targetRole: 'worker' },
        preferenceKey: 'complaint_updates',
      });
    }
    if (payload.creatorUserId) {
      if (io) io.to(`user:${payload.creatorUserId}`).emit('society:complaint_updated', payload);
      await processorDeps.emitNotification({
        recipientId: payload.creatorUserId,
        actorId: payload.assignedBy,
        type: 'info',
        title: 'Complaint Assigned',
        message: `Your complaint #CMP-${String(payload.complaintId).padStart(4, '0')} has been assigned to staff.`,
        data: { societyId: Number(societyId), complaintId: payload.complaintId, target: 'society_complaint', profileRole: 'resident', targetRole: 'resident' },
        preferenceKey: 'complaint_updates',
      });
    }
  }

  // 4. Poll Created -> Notify Members
  if (event.event_type === 'society.poll_created') {
    const members = await processorDeps.findSocietyMembers(societyId);
    await Promise.all(members.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: payload.createdBy,
      type: 'info',
      title: 'New Society Poll',
      message: payload.question || 'A new poll is open for voting.',
      data: { societyId: Number(societyId), pollId: payload.pollId, target: 'society_poll' },
      preferenceKey: 'society_announcements',
    })));
  }

  // 4b. Emergency Alert -> Notify Active Society Members Urgently
  if (event.event_type === 'society.emergency_alert' || event.event_type === OUTBOX_EVENT_TYPES.SOCIETY_EMERGENCY_ALERT) {
    const members = await processorDeps.findSocietyMembers(societyId);
    await Promise.all(members.map((row) => processorDeps.emitNotification({
      recipientId: row.user_id,
      actorId: payload.triggeredBy,
      type: 'emergency',
      title: payload.title || 'Society Emergency Alert',
      message: payload.message || 'An emergency alert has been issued by your society.',
      data: { societyId: Number(societyId), severity: payload.severity || 'critical', target: 'society_emergency' },
    })));
  }

  // 4c. Membership Role Change / Removal -> Notify Resident
  if (event.event_type === 'society.role_changed' && payload.userId) {
    await processorDeps.emitNotification({
      recipientId: payload.userId,
      actorId: payload.updatedBy || null,
      type: 'info',
      title: 'Society Role Updated',
      message: `Your society role has been updated to ${payload.newRole || 'member'}.`,
      data: { societyId: Number(societyId), target: 'society', profileRole: 'resident', targetRole: 'resident' },
    });
  }
  if (event.event_type === 'society.member_removed' && payload.userId) {
    await processorDeps.emitNotification({
      recipientId: payload.userId,
      actorId: payload.removedBy || null,
      type: 'alert',
      title: 'Removed from Society',
      message: 'Your society membership has been removed by the society administration.',
      data: { societyId: Number(societyId), target: 'society', profileRole: 'resident', targetRole: 'resident' },
    });
  }

  // 5. Document Lifecycle & Notification Events
  if (event.event_type.startsWith('society.document_') || event.event_type.startsWith('society.resident_document_')) {
    await dispatchDocumentNotification(event.event_type, payload).catch(err => {
      logger.error('OUTBOX', 'document_notification_dispatch_failed', { eventId: event.id, error: err.message });
    });
  }

  logger.info('OUTBOX', 'society_event_processed', { eventId: event.id, eventType: event.event_type, societyId });
};

// ── Handler Registry ─────────────────────────────────────────────
const handlers = {
  [OUTBOX_EVENT_TYPES.MESSAGE_CREATED]: handleMessageCreated,
  [OUTBOX_EVENT_TYPES.POST_CREATED]:    handlePostCreated,
  [OUTBOX_EVENT_TYPES.POST_DELETED]:    handlePostDeleted,
  [OUTBOX_EVENT_TYPES.POST_LIKED]:      handlePostLiked,
  [OUTBOX_EVENT_TYPES.POST_UNLIKED]:    handlePostUnliked,
  [OUTBOX_EVENT_TYPES.POST_COMMENTED]:  handlePostCommented,
  [OUTBOX_EVENT_TYPES.POST_SHARED]:     handlePostShared,
  [OUTBOX_EVENT_TYPES.COMMUNITY_CREATED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_UPDATED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_DELETED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_JOINED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_LEFT]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_REQUEST]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_APPROVED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_JOIN_REJECTED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_REMOVED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_MEMBER_BANNED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_ROLE_CHANGED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_ANNOUNCEMENT]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_POLL_CREATED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.COMMUNITY_INVITED]: handleCommunityEvent,
  [OUTBOX_EVENT_TYPES.EVENT_CREATED]: handleEventCreated,
  [OUTBOX_EVENT_TYPES.EVENT_UPDATED]: handleEventUpdated,
  [OUTBOX_EVENT_TYPES.EVENT_CANCELLED]: handleEventCancelled,
  [OUTBOX_EVENT_TYPES.EVENT_DELETED]: handleEventDeleted,
  [OUTBOX_EVENT_TYPES.EVENT_RSVP_CHANGED]: handleEventRsvpChanged,
  [OUTBOX_EVENT_TYPES.EVENT_REMINDER_REQUIRED]: handleEventReminderRequired,
  [OUTBOX_EVENT_TYPES.EVENT_INVITATION_RECEIVED]: handleEventInvitationReceived,
  [OUTBOX_EVENT_TYPES.EVENT_INVITATION_ACCEPTED]: handleEventInvitationResponse,
  [OUTBOX_EVENT_TYPES.EVENT_INVITATION_DECLINED]: handleEventInvitationResponse,
  [OUTBOX_EVENT_TYPES.SOCIETY_EMERGENCY_ALERT]: handleSocietyEvent,
  'society.emergency_alert': handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_CREATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_UPDATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_DELETED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_MEMBER_JOINED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_MEMBER_APPROVED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_MEMBER_REJECTED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_MEMBER_REMOVED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_ROLE_CHANGED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_OWNERSHIP_TRANSFERRED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_ANNOUNCEMENT_CREATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_COMPLAINT_CREATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_COMPLAINT_STATUS_CHANGED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_CREATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_ARRIVED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_APPROVED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_DENIED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_CHECKED_IN]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_VISITOR_CHECKED_OUT]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_PARKING_ALLOCATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_POLL_CREATED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_POLL_VOTED]: handleSocietyEvent,
  [OUTBOX_EVENT_TYPES.SOCIETY_POLL_CLOSED]: handleSocietyEvent,
  'society.created': handleSocietyEvent,
  'society.updated': handleSocietyEvent,
  'society.deleted': handleSocietyEvent,
  'society.member_joined': handleSocietyEvent,
  'society.member_approved': handleSocietyEvent,
  'society.member_rejected': handleSocietyEvent,
  'society.member_removed': handleSocietyEvent,
  'society.role_changed': handleSocietyEvent,
  'society.ownership_transferred': handleSocietyEvent,
  'society.announcement_created': handleSocietyEvent,
  'society.complaint_created': handleSocietyEvent,
  'society.complaint_status_changed': handleSocietyEvent,
  'society.complaint_assigned': handleSocietyEvent,
  'society.visitor_created': handleSocietyEvent,
  'society.visitor_arrived': handleSocietyEvent,
  'society.visitor_approved': handleSocietyEvent,
  'society.visitor_denied': handleSocietyEvent,
  'society.visitor_checked_in': handleSocietyEvent,
  'society.visitor_checked_out': handleSocietyEvent,
  'society.parking_allocated': handleSocietyEvent,
  'society.poll_created': handleSocietyEvent,
  'society.poll_voted': handleSocietyEvent,
  'society.poll_closed': handleSocietyEvent,
  'society.document_uploaded': handleSocietyEvent,
  'society.document_created': handleSocietyEvent,
  'society.document_submitted_for_review': handleSocietyEvent,
  'society.document_reviewed': handleSocietyEvent,
  'society.document_approved': handleSocietyEvent,
  'society.document_published': handleSocietyEvent,
  'society.document_rejected': handleSocietyEvent,
  'society.document_archived': handleSocietyEvent,
  'society.document_version_published': handleSocietyEvent,
  'society.document_acknowledgement_required': handleSocietyEvent,
  'society.document_expiring': handleSocietyEvent,
  'society.document_expired': handleSocietyEvent,
  'society.document_acknowledged': handleSocietyEvent,
  'society.resident_document_shared': handleSocietyEvent,
  'society.resident_document_reviewed': handleSocietyEvent,
  'society.resident_document_verified': handleSocietyEvent,
  'society.resident_document_rejected': handleSocietyEvent,

};

/**
 * Process a single outbox event.
 * At-least-once delivery: already-published events are skipped.
 */
export const processEvent = async (event, context = {}) => {
  if (!event?.id) {
    logger.warn('OUTBOX', 'invalid_event', { reason: 'missing_id' });
    return { ok: false, reason: 'invalid_event' };
  }

  const fresh = await processorDeps.loadOutboxEvent(event.id);
  if (!fresh) {
    logger.warn('OUTBOX', 'invalid_event', { eventId: event.id, reason: 'not_found' });
    return { ok: false, reason: 'not_found' };
  }

  if (fresh.status === OUTBOX_STATUS.PUBLISHED) {
    return { ok: true, reason: 'already_published' };
  }

  const eventType = fresh.event_type;
  const handler = handlers[eventType];

  if (!handler) {
    logger.warn('OUTBOX', 'invalid_event', { eventId: fresh.id, eventType, reason: 'unknown_event_type' });
    await processorDeps.markFailed(fresh.id, `Unknown event_type: ${eventType}`);
    return { ok: false, reason: 'unknown_event_type' };
  }

  try {
    await processorDeps.markProcessing(fresh.id);
    await handler(fresh, context);
    await processorDeps.markPublished(fresh.id);
    return { ok: true };
  } catch (error) {
    logger.error('OUTBOX', 'outbox_event_processing_failure', {
      eventId: fresh.id,
      eventType,
      error: error.message,
    });
    await processorDeps.markFailed(fresh.id, error).catch((markErr) => {
      logger.error('OUTBOX', 'outbox_mark_failed_error', { eventId: fresh.id, error: markErr.message });
    });
    return { ok: false, reason: 'processing_failed', error: error.message };
  }
};

export default { processEvent, processorDeps };
