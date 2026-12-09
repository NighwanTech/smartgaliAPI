import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import jwt from 'jsonwebtoken';
import User from './modules/user/user.model.js';
import ChatParticipant from './modules/chat_participant/chat_participant.model.js';
import Chat from './modules/chat/chat.model.js';
import CommunityMember from './modules/communityMember/communityMember.model.js';
import SocietyProfile from './modules/society_profile/society_profile.model.js';
import SocietyMember from './modules/society_member/society_member.model.js';
import Community from './modules/community/community.model.js';
import Event from './modules/event/event.model.js';
import EventParticipant from './modules/event_participant/event_participant.model.js';
import Message from './modules/message/message.model.js';
import MessageReceipt from './modules/message_receipt/message_receipt.model.js';
import { markDelivered, markRead } from './modules/message_receipt/message_receipt.service.js';
import { getPubClient, getSubClient, getIsRedisAvailable } from './config/redis.js';
import env from './config/env.js';
import { logger } from './utils/logger.js';
import { normalizeMediaPayload } from './utils/mediaUrl.js';
import {
  socketConnectionsActive,
  socketConnectionsTotal,
  socketDisconnectionsTotal,
  socketConnectionErrors,
  presenceUpdatesTotal,
} from './monitoring/metrics.js';
import {
  markUserOnline,
  touchUserPresence,
  handleUserSocketDisconnect,
  PRESENCE_TTL_SECONDS,
  presenceDeps,
  presenceRedisKey,
} from './infrastructure/presence/presence.js';
import UserProfile from './modules/userProfile/userProfile.model.js';
import BusinessProfile from './modules/business_profile/business_profile.model.js';

const PRESENCE_HEARTBEAT_MS = 60_000;
const PRESENCE_CHECK_TIMEOUT_MS = 1500;
const TYPING_PARTICIPANTS_TTL_MS = 30_000;
const userSocketsMap = new Map();
let _io = null;

const resolveUserOnlineStatus = async (io, targetUid) => {
  const numId = Number(targetUid);
  if (!Number.isFinite(numId) || numId <= 0) return false;

  const strId = String(numId);
  const numSockets = userSocketsMap.get(numId)?.size || 0;
  const strSockets = userSocketsMap.get(strId)?.size || 0;
  if (numSockets + strSockets > 0) return true;

  if (presenceDeps.isRedisAvailable()) {
    try {
      const live = await presenceDeps.cacheGet(presenceRedisKey(numId));
      if (live) return true;
    } catch (_) {}
  }

  try {
    const count = await Promise.race([
      presenceDeps.countUserSockets(io, strId),
      new Promise((resolve) => setTimeout(() => resolve(0), PRESENCE_CHECK_TIMEOUT_MS)),
    ]);
    return count > 0;
  } catch (_) {
    return false;
  }
};

export const getIO = () => _io;

export const initSocket = (httpServer) => {
  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
      credentials: true,
    },
    transports: ['websocket', 'polling'],
    pingTimeout: 30000,
    pingInterval: 25000,
  });

  _io = io;

  io.use(async (socket, next) => {
    try {
      const rawHeader = socket.handshake.headers?.authorization;
      const token =
        socket.handshake.auth?.token ||
        (rawHeader ? rawHeader.replace(/^Bearer\s+/i, '').trim() : null);

      if (!token) {
        socketConnectionErrors.inc();
        return next(new Error('Authentication token required'));
      }

      const secret = env.jwt?.secret || env.JWT_SECRET || process.env.JWT_SECRET;
      const decoded = jwt.verify(token, secret);
      const targetUserId = decoded.id || decoded.userId || Number(decoded.sub);
      const user = await User.findOne({
        where: { userId: targetUserId, is_active: true, is_deleted: false },
        attributes: ['userId', 'userName', 'status'],
      });

      if (!user) {
        socketConnectionErrors.inc();
        return next(new Error('User not found or inactive'));
      }

      socket.userId = user.userId;
      socket.user = user;
      return next();
    } catch (error) {
      socketConnectionErrors.inc();
      return next(new Error(error.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    const uid = Number(socket.userId);
    socket.userId = uid;
    logger.socketConnect({ socketId: socket.id, userId: uid });
    socketConnectionsTotal.inc();
    socketConnectionsActive.inc();

    const wasOfflineLocally = !userSocketsMap.has(uid) || userSocketsMap.get(uid).size === 0;
    if (!userSocketsMap.has(uid)) userSocketsMap.set(uid, new Set());
    userSocketsMap.get(uid).add(socket.id);
    socket.join(`user:${uid}`);
    socket.join(`user_${uid}`);
    socket._verifiedChats = new Set();
    socket._activeTypingChats = new Set();
    socket._chatParticipantsCache = new Map();

    // Enterprise: Auto-join Business Owner rooms
    (async () => {
      try {
        const bizList = await BusinessProfile.findAll({
          where: { userId: uid },
          attributes: ['id'],
        });
        for (const biz of bizList) {
          socket.join(`business_${biz.id}`);
          socket.join(`business:${biz.id}`);
        }
      } catch (err) {
        logger.warn('SOCKET', 'business_room_join_failed', { userId: uid, error: err.message });
      }
    })();

    const presenceReady = markUserOnline(uid)
      .then((becameOnline) => {
        if (becameOnline) {
          presenceUpdatesTotal.inc({ type: 'online' });
        }
        // Always broadcast online when transitioning in Redis OR when first socket connects locally
        // (protects against stale 90s Redis TTL suppressing online dots on quick reconnects).
        if (becameOnline || wasOfflineLocally) {
          io.emit('presence:online', { userId: uid, isOnline: true });
        }
      })
      .catch((err) => logger.error('SOCKET', 'presence_online_failed', { userId: uid, error: err.message }));

    // Sweep undelivered receipts for this user (notifies senders with double grey tick)
    (async () => {
      try {
        const pendingReceipts = await MessageReceipt.findAll({
          where: { user_id: uid, delivered_at: null },
          limit: 100,
          include: [{
            model: Message,
            as: 'message',
            attributes: ['id', 'chat_id', 'sender_id'],
            where: { is_deleted: false },
          }],
        });
        if (pendingReceipts.length > 0) {
          const now = new Date();
          const msgIds = pendingReceipts.map((r) => r.message_id);
          await MessageReceipt.update(
            { delivered_at: now },
            { where: { user_id: uid, message_id: msgIds, delivered_at: null } }
          );
          for (const r of pendingReceipts) {
            if (r.message?.sender_id) {
              io.to(`user:${r.message.sender_id}`).emit('message:delivered', {
                messageId: r.message_id,
                chatId: r.message.chat_id,
                userId: uid,
                deliveredAt: now,
              });
            }
          }
        }
      } catch (err) {
        logger.warn('SOCKET', 'undelivered_sweep_failed', { userId: uid, error: err.message });
      }
    })();

    const heartbeat = setInterval(() => {
      touchUserPresence(uid).catch(() => {});
    }, PRESENCE_HEARTBEAT_MS);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    socket.on('user:online', async (_payload = {}, acknowledge) => {
      try {
        const becameOnline = await markUserOnline(uid);
        if (becameOnline) {
          presenceUpdatesTotal.inc({ type: 'online' });
        }
        io.emit('presence:online', { userId: uid, isOnline: true });
      } catch (_) {
        touchUserPresence(uid).catch(() => {});
      }
      if (typeof acknowledge === 'function') {
        acknowledge({ ok: true, userId: uid });
      }
    });

    socket.on('presence:ping', (_payload = {}, acknowledge) => {
      touchUserPresence(uid).catch(() => {});
      if (typeof acknowledge === 'function') acknowledge({ ok: true, userId: uid });
    });

    socket.on('presence:check', async ({ userId: targetUid } = {}, acknowledge) => {
      if (!targetUid) return typeof acknowledge === 'function' && acknowledge({ isOnline: false });
      try {
        const numId = Number(targetUid);
        const isOnline = await resolveUserOnlineStatus(io, numId);
        if (typeof acknowledge === 'function') {
          acknowledge({ ok: true, userId: numId, isOnline });
        }
      } catch (err) {
        if (typeof acknowledge === 'function') {
          acknowledge({ ok: false, isOnline: false });
        }
      }
    });

    socket.on('presence:check-batch', async ({ userIds } = {}, acknowledge) => {
      if (typeof acknowledge !== 'function') return;
      try {
        const ids = [
          ...new Set(
            (Array.isArray(userIds) ? userIds : [])
              .map((id) => Number(id))
              .filter((n) => Number.isFinite(n) && n > 0),
          ),
        ].slice(0, 100);
        const entries = await Promise.all(
          ids.map(async (targetId) => [String(targetId), await resolveUserOnlineStatus(io, targetId)]),
        );
        acknowledge({ ok: true, statuses: Object.fromEntries(entries) });
      } catch (err) {
        acknowledge({ ok: false, statuses: {} });
      }
    });

    const getOtherParticipantIdsForTyping = async (cid) => {
      const cached = socket._chatParticipantsCache.get(cid);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.userIds;
      }
      const rows = await ChatParticipant.findAll({
        where: { chat_id: cid, is_deleted: false },
        attributes: ['user_id'],
      });
      const memberIds = rows.map((r) => Number(r.user_id)).filter((n) => Number.isFinite(n) && n > 0);
      const isMember = memberIds.includes(uid);
      if (!isMember) return null;
      const others = memberIds.filter((id) => id !== uid);
      socket._chatParticipantsCache.set(cid, {
        userIds: others,
        expiresAt: Date.now() + TYPING_PARTICIPANTS_TTL_MS,
      });
      return others;
    };

    const emitTypingState = (cid, otherIds, typingFlag) => {
      const targetRooms = [`chat:${cid}`];
      if (Array.isArray(otherIds)) {
        for (const otherId of otherIds) {
          targetRooms.push(`user:${otherId}`, `user_${otherId}`);
        }
      }
      socket.to(targetRooms).emit('chat:typing', {
        chatId: cid,
        userId: uid,
        isTyping: Boolean(typingFlag),
      });
    };

    socket.on('chat:typing', async ({ chatId, isTyping } = {}) => {
      const cid = Number(chatId);
      if (!cid) return;
      try {
        let otherIds = await getOtherParticipantIdsForTyping(cid);
        if (otherIds === null) return;

        if (!socket.rooms.has(`chat:${cid}`)) {
          await socket.join(`chat:${cid}`);
          socket._verifiedChats.add(cid);
        }

        const typingFlag = Boolean(isTyping);
        if (typingFlag) {
          socket._activeTypingChats.add(cid);
        } else {
          socket._activeTypingChats.delete(cid);
        }

        emitTypingState(cid, otherIds, typingFlag);
      } catch (err) {
        logger.warn('SOCKET', 'typing_emit_failed', { chatId: cid, userId: uid, error: err.message });
      }
    });

    // ── user:join:post (Phase 13: Real-Time Post Comments & Replies) ───────────
    socket.on('user:join:post', async ({ postId } = {}, acknowledge) => {
      const pid = Number(postId);
      if (!pid) {
        return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'postId is required' });
      }
      socket.join('post:' + pid);
      socket.join('post_' + pid);
      if (typeof acknowledge === 'function') acknowledge({ ok: true, room: 'post:' + pid });
    });

    socket.on('user:leave:post', ({ postId } = {}) => {
      const pid = Number(postId);
      if (pid) {
        socket.leave('post:' + pid);
        socket.leave('post_' + pid);
      }
    });

    // ── user:join:chat ────────────────────────────────────────────────────────
    socket.on('user:join:chat', async ({ chatId } = {}, acknowledge) => {
      if (!chatId) return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'chatId is required' });
      try {
        const membership = await ChatParticipant.findOne({
          where: { chat_id: chatId, user_id: uid, is_deleted: false },
          attributes: ['id'],
        });
        if (!membership) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Not a chat member' });
        }
        const chat = await Chat.findOne({
          where: { id: chatId, is_deleted: false },
          attributes: ['chat_type', 'community_id', 'event_id'],
        });
        if (!chat) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Chat not found' });
        }
        const isGlobalAdmin = ['admin', 'super_admin'].includes(socket.user?.userRole ?? socket.user?.role);
        if (chat.chat_type === 'community' && !isGlobalAdmin) {
          const [activeCommunity, activeCommunityMember] = await Promise.all([
            Community.findOne({
              where: {
                communityId: chat.community_id,
                status: 'active',
                is_deleted: false,
              },
              attributes: ['communityId', 'created_by'],
            }),
            CommunityMember.findOne({
              where: {
                community_id: chat.community_id,
                user_id: uid,
                status: 'active',
                is_deleted: false,
              },
              attributes: ['communityMemberId'],
            }),
          ]);
          const isOwner = activeCommunity && Number(activeCommunity.created_by) === Number(uid);
          if (!activeCommunity || (!activeCommunityMember && !isOwner)) {
            return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Active community membership required' });
          }
        } else if (chat.chat_type === 'event' && !isGlobalAdmin) {
          const event = await Event.findOne({
            where: { id: chat.event_id, is_deleted: false },
            attributes: ['id', 'created_by', 'community_id', 'status'],
          });
          if (!event || event.status === 'cancelled') {
            return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Event is cancelled or inactive' });
          }

          const isEventCreator = Number(event.created_by) === Number(uid);
          let isCommAdminOrMod = false;
          if (event.community_id) {
            const commMemb = await CommunityMember.findOne({
              where: { community_id: event.community_id, user_id: uid, status: 'active', is_deleted: false },
              attributes: ['role'],
            });
            isCommAdminOrMod = commMemb?.role === 'admin' || commMemb?.role === 'moderator';
          }

          if (!isEventCreator && !isCommAdminOrMod) {
            const eventParticipant = await EventParticipant.findOne({
              where: {
                event_id: chat.event_id,
                user_id: uid,
                status: ['going', 'interested'],
                is_deleted: false,
                is_active: true,
              },
              attributes: ['id'],
            });
            if (!eventParticipant) {
              return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Active RSVP required for event chat' });
            }
          }
        }
        const cid = Number(chatId);
        await socket.join(`chat:${cid}`);
        socket._verifiedChats.add(cid);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, chatId: cid });
      } catch (error) {
        logger.error('SOCKET', 'join_chat_failed', { chatId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to join chat' });
      }
    });

    socket.on('user:leave:chat', ({ chatId }) => {
      const cid = Number(chatId);
      if (!cid) return;
      socket._verifiedChats.delete(cid);
      if (socket._activeTypingChats.delete(cid)) {
        const cached = socket._chatParticipantsCache.get(cid);
        emitTypingState(cid, cached?.userIds, false);
      }
      socket.leave(`chat:${cid}`);
    });

    // ── user:join:community (Phase 12) ────────────────────────────────────────
    socket.on('user:join:community', async ({ communityId } = {}, acknowledge) => {
      if (!communityId) return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'communityId is required' });
      try {
        const community = await Community.findOne({
          where: { communityId, status: 'active', is_deleted: false },
        });
        if (!community) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Community not found' });
        }

        if (community.is_private) {
          const membership = await CommunityMember.findOne({
            where: { community_id: communityId, user_id: uid, status: 'active', is_deleted: false },
          });
          if (!membership && Number(community.created_by) !== Number(uid)) {
            return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Active membership required for private community' });
          }
        } else {
          const bannedMembership = await CommunityMember.findOne({
            where: { community_id: communityId, user_id: uid, status: 'banned' },
          });
          if (bannedMembership) {
            return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Banned from community' });
          }
        }

        await socket.join(`community:${communityId}`);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, communityId });
      } catch (error) {
        logger.error('SOCKET', 'join_community_failed', { communityId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to join community room' });
      }
    });


    // ── user:join:society (Enterprise Real-Time Society Room) ─────────────────
    socket.on('user:join:society', async ({ societyId } = {}, acknowledge) => {
      if (!societyId) return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'societyId is required' });
      try {
        const society = await SocietyProfile.findOne({
          where: { id: societyId, is_deleted: false },
        });
        if (!society) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Society not found' });
        }

        const isOwner = Number(society.user_id) === Number(uid);
        if (!isOwner) {
          const membership = await SocietyMember.findOne({
            where: { society_id: societyId, user_id: uid, status: 'active', is_deleted: false },
          });
          if (!membership) {
            return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Active society membership required' });
          }
        }

        await socket.join(`society:${societyId}`);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, societyId });
      } catch (error) {
        logger.error('SOCKET', 'join_society_failed', { societyId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to join society room' });
      }
    });

    socket.on('user:leave:society', ({ societyId }) => {
      if (!societyId) return;
      socket.leave(`society:${societyId}`);
    });

    socket.on('user:leave:community', ({ communityId }) => {
      if (!communityId) return;
      socket.leave(`community:${communityId}`);
    });

    // ── user:join:business (Enterprise Real-Time Store Room) ──────────────────
    socket.on('user:join:business', async ({ businessId } = {}, acknowledge) => {
      if (!businessId) return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'businessId is required' });
      try {
        await socket.join(`business_${businessId}`);
        await socket.join(`business:${businessId}`);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, businessId });
      } catch (error) {
        logger.error('SOCKET', 'join_business_failed', { businessId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to join business room' });
      }
    });

    socket.on('user:leave:business', ({ businessId } = {}) => {
      if (!businessId) return;
      socket.leave(`business_${businessId}`);
      socket.leave(`business:${businessId}`);
    });

    socket.on('message:delivered', async ({ messageId } = {}, acknowledge) => {
      try {
        const message = await Message.findOne({
          where: { id: messageId, is_deleted: false },
          attributes: ['id', 'chat_id', 'sender_id'],
        });
        const deliveredAt = message && await markDelivered({ messageId, userId: uid });
        if (!message || !deliveredAt) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Receipt not found' });
        }
        const payload = { messageId, chatId: message.chat_id, userId: uid, deliveredAt };
        io.to(`user:${message.sender_id}`).emit('message:delivered', payload);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, ...payload });
      } catch (error) {
        logger.error('SOCKET', 'delivery_receipt_failed', { messageId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to update receipt' });
      }
    });

    socket.on('message:read', async ({ messageId } = {}, acknowledge) => {
      try {
        const message = await Message.findOne({
          where: { id: messageId, is_deleted: false },
          attributes: ['id', 'chat_id', 'sender_id'],
        });
        const readAt = message && await markRead({ messageId, userId: uid });
        if (!message || !readAt) {
          return typeof acknowledge === 'function' && acknowledge({ ok: false, error: 'Receipt not found' });
        }
        const payload = { messageId, chatId: message.chat_id, userId: uid, readAt };
        io.to(`user:${message.sender_id}`).emit('message:read', payload);
        if (typeof acknowledge === 'function') acknowledge({ ok: true, ...payload });
      } catch (error) {
        logger.error('SOCKET', 'read_receipt_failed', { messageId, userId: uid, error: error.message });
        if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Unable to update receipt' });
      }
    });

    socket.on('disconnect', async () => {
      clearInterval(heartbeat);
      const disconnectUid = socket.userId;
      if (socket._activeTypingChats?.size > 0) {
        for (const cid of socket._activeTypingChats) {
          const cached = socket._chatParticipantsCache.get(cid);
          emitTypingState(cid, cached?.userIds, false);
        }
        socket._activeTypingChats.clear();
      }
      if (disconnectUid) {
        const sockets = userSocketsMap.get(disconnectUid);
        if (sockets) {
          sockets.delete(socket.id);
          if (sockets.size === 0) userSocketsMap.delete(disconnectUid);
        }
        await presenceReady;
        const result = await handleUserSocketDisconnect(io, disconnectUid);
        if (result.offline) {
          presenceUpdatesTotal.inc({ type: 'offline' });
          io.emit('presence:offline', {
            userId: Number(disconnectUid),
            isOnline: false,
            last_seen: result.lastSeen,
          });
        }
      }
      logger.socketDisconnect({ socketId: socket.id, userId: disconnectUid });
      socketDisconnectionsTotal.inc();
      socketConnectionsActive.dec();
    });
  });

  if (getIsRedisAvailable()) {
    const pub = getPubClient();
    const sub = getSubClient();
    if (pub && sub) {
      io.adapter(createAdapter(pub, sub));
      console.log('✅ Socket.IO Redis adapter configured.');
    }
  } else {
    console.warn('⚠️  Socket.IO emitter: Redis unavailable — worker emits will not reach API clients');
  }

  return io;
};

export const broadcastMessage = async (io, chatId, message) => {
  const payload = normalizeMediaPayload(message);
  io.to(`chat:${chatId}`).emit('chat:message', payload);
  try {
    const participants = await ChatParticipant.findAll({
      where: { chat_id: chatId, is_deleted: false },
      attributes: ['user_id'],
    });
    for (const p of participants) {
      io.to(`user:${p.user_id}`).emit('chat:message', payload);
      io.to(`user_${p.user_id}`).emit('chat:message', payload);
    }
  } catch (err) {
    logger.warn('SOCKET', 'broadcast_user_rooms_failed', { chatId, error: err.message });
  }
};

export const revokeUserFromChatRoom = async (chatId, userId) => {
  if (!_io) return;
  const cid = Number(chatId);
  const sockets = await _io.in(`user:${userId}`).fetchSockets();
  await Promise.all(sockets.map((socket) => {
    socket._verifiedChats?.delete(cid);
    socket._chatParticipantsCache?.delete(cid);
    return socket.leave(`chat:${cid}`);
  }));
  _io.to(`user:${userId}`).emit('chat:access-revoked', { chatId: cid });
};


export const revokeUserFromSocietyRoom = async (societyId, userId) => {
  if (!_io) return;
  const sockets = await _io.in(`user:${userId}`).fetchSockets();
  await Promise.all(sockets.map((socket) => socket.leave(`society:${societyId}`)));
  _io.to(`user:${userId}`).emit('society:access-revoked', { societyId: Number(societyId) });
};

export const isUserOnlineLocal = (userId) =>
  (userSocketsMap.get(Number(userId))?.size || 0) > 0 ||
  (userSocketsMap.get(String(userId))?.size || 0) > 0;

export const resetLocalPresenceMapForTests = () => {
  userSocketsMap.clear();
};
