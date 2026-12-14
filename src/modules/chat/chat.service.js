import {
  Op,
  col,
  fn,
  where as sequelizeWhere,
} from 'sequelize';
import sequelize from '../../config/db.js';
import Chat from './chat.model.js';
import ChatParticipant from '../chat_participant/chat_participant.model.js';
import Message from '../message/message.model.js';
import MessageDeletion from '../message_deletion/message_deletion.model.js';
import User from '../user/user.model.js';
import UserProfile from '../userProfile/userProfile.model.js';
import Community from '../community/community.model.js';
import Event from '../event/event.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import ServiceProviderProfile from '../service_provider_profile/service_provider_profile.model.js';
import ServiceListing from '../service_listing/service_listing.model.js';
import fs from 'fs';
import path from 'path';
import env from '../../config/env.js';
import { normalizeMediaUrl } from '../../utils/mediaUrl.js';
import { getOnlineFlagsForPush } from '../../infrastructure/presence/presence.js';
import { getIO, isUserOnlineLocal } from '../../socket.js';

const normalizeRecipientPhone = (value) => {
  const trimmed = String(value ?? '').trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    const error = new Error('phoneNumber must contain 7 to 15 digits');
    error.statusCode = 400;
    throw error;
  }
  return `${hasPlus ? '+' : ''}${digits}`;
};

export const resolveOneToOneTarget = async ({
  targetUserId,
  phoneNumber,
  providerId,
  listingId,
}) => {
  let effectiveTargetUserId = targetUserId ?? null;

  if (effectiveTargetUserId == null && phoneNumber == null) {
    if (providerId != null && Number(providerId) > 0) {
      const prov = await ServiceProviderProfile.findOne({
        where: { id: Number(providerId), is_deleted: false },
        attributes: ['id', 'user_id'],
      });
      if (prov?.user_id) {
        effectiveTargetUserId = Number(prov.user_id);
      }
    } else if (listingId != null && Number(listingId) > 0) {
      const listing = await ServiceListing.findOne({
        where: { id: Number(listingId), is_deleted: false },
        attributes: ['id', 'provider_id'],
        include: [
          {
            model: ServiceProviderProfile,
            as: 'provider',
            attributes: ['id', 'user_id'],
            required: false,
          },
        ],
      });
      if (listing?.provider?.user_id) {
        effectiveTargetUserId = Number(listing.provider.user_id);
      }
    }
  }

  if ((effectiveTargetUserId == null) === (phoneNumber == null)) {
    const error = new Error('Provide exactly one of targetUserId, phoneNumber, providerId, or listingId');
    error.statusCode = 400;
    throw error;
  }

  const activeUserWhere = {
    is_deleted: false,
    is_active: true,
    status: 'active',
  };
  let user;
  if (effectiveTargetUserId != null) {
    user = await User.findOne({
      where: { ...activeUserWhere, userId: effectiveTargetUserId },
      attributes: ['userId'],
    });
  } else {
    const normalized = normalizeRecipientPhone(phoneNumber);
    const digits = normalized.replace(/\D/g, '');
    const candidates = [...new Set([normalized, digits, `+${digits}`])];
    user = await User.findOne({
      where: { ...activeUserWhere, phone: { [Op.in]: candidates } },
      attributes: ['userId'],
    });

    if (!user) {
      const normalizedPhoneColumn = [' ', '-', '(', ')', '+'].reduce(
        (expression, character) =>
          fn('REPLACE', expression, character, ''),
        col('phone'),
      );
      user = await User.findOne({
        where: {
          ...activeUserWhere,
          [Op.and]: sequelizeWhere(normalizedPhoneColumn, digits),
        },
        attributes: ['userId'],
      });
    }
  }

  if (!user) {
    const error = new Error('The requested chat recipient is unavailable');
    error.statusCode = 404;
    throw error;
  }
  return user.userId;
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. Get My Chats (Chat List Screen)
//    Returns all chats for a user — sorted by pinned + last_message_at DESC,
//    with batched last message preview, unread count, member count, and live presence.
// ─────────────────────────────────────────────────────────────────────────────
export const getMyChats = async (userId) => {
  // Fetch all participant rows for this user
  const participations = await ChatParticipant.findAll({
    where: { user_id: userId, is_deleted: false },
    include: [
      {
        model: Chat,
        as: 'chat',
        where: { is_deleted: false },
        include: [
          { model: User,            as: 'creator',   attributes: ['userId', 'userName'] },
          { model: Community,       as: 'community', attributes: ['communityId', 'communityName'] },
          { model: Event,           as: 'event',     attributes: ['id', 'title'] },
          { model: BusinessProfile, as: 'business',  attributes: ['id', 'business_name'] },
        ],
      },
    ],
    order: [[{ model: Chat, as: 'chat' }, 'last_message_at', 'DESC']],
  });

  const entries = participations
    .map((p) => ({
      p,
      chat: typeof p.chat?.toJSON === 'function' ? p.chat.toJSON() : p.chat,
    }))
    .filter((entry) => entry.chat);
  if (entries.length === 0) return [];

  const allChatIds = [...new Set(entries.map((e) => e.chat.id).filter(Boolean))];
  const lastMessageIds = [...new Set(entries.map((e) => e.chat.last_message_id).filter(Boolean))];
  const oneToOneChatIds = [
    ...new Set(
      entries
        .filter((e) => e.chat.chat_type === 'one_to_one')
        .map((e) => e.chat.id)
        .filter(Boolean),
    ),
  ];

  // Batched hydration eliminates 2N per-chat queries for last message & 1:1 participant
  const [lastMessages, otherParticipants, participantCountRows] = await Promise.all([
    lastMessageIds.length > 0
      ? Message.findAll({
          where: { id: lastMessageIds },
          attributes: ['id', 'message', 'message_type', 'media_url', 'created_at', 'sender_id'],
          include: [{ model: User, as: 'sender', attributes: ['userId', 'userName'] }],
        })
      : Promise.resolve([]),
    oneToOneChatIds.length > 0
      ? ChatParticipant.findAll({
          where: {
            chat_id: oneToOneChatIds,
            user_id: { [Op.ne]: userId },
            is_deleted: false,
          },
          include: [
            {
              model: User,
              as: 'user',
              attributes: ['userId', 'userName', 'phone'],
              include: [{ model: UserProfile, as: 'profile', attributes: ['fullName', 'avatarUrl', 'is_online', 'last_seen'] }],
            },
          ],
        })
      : Promise.resolve([]),
    allChatIds.length > 0
      ? ChatParticipant.findAll({
          where: { chat_id: allChatIds, is_deleted: false },
          attributes: ['chat_id', [fn('COUNT', col('id')), 'member_count']],
          group: ['chat_id'],
          raw: true,
        }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const lastMessageById = new Map(lastMessages.map((m) => [Number(m.id), m]));

  // Respect per-user message deletions for chat list preview (WhatsApp-style)
  let deletedLastMessageIds = new Set();
  if (lastMessageIds.length > 0 && MessageDeletion?.findAll) {
    try {
      const hiddenRows = await MessageDeletion.findAll({
        where: { message_id: lastMessageIds, user_id: userId },
        attributes: ['message_id'],
      });
      deletedLastMessageIds = new Set(hiddenRows.map((r) => Number(r.message_id)));
    } catch (_) {}
  }

  const replacementLastByChatId = new Map();
  if (deletedLastMessageIds.size > 0) {
    const affectedChatIds = entries
      .filter((e) => deletedLastMessageIds.has(Number(e.chat.last_message_id)))
      .map((e) => Number(e.chat.id));
    await Promise.all(
      affectedChatIds.map(async (cid) => {
        try {
          const userHiddenIds = await MessageDeletion.findAll({
            where: { user_id: userId },
            attributes: ['message_id'],
            raw: true,
          });
          const excluded = userHiddenIds.map((r) => Number(r.message_id));
          const latestVisible = await Message.findOne({
            where: {
              chat_id: cid,
              is_deleted: false,
              ...(excluded.length > 0 ? { id: { [Op.notIn]: excluded } } : {}),
            },
            order: [['id', 'DESC']],
            attributes: ['id', 'message', 'message_type', 'media_url', 'created_at', 'sender_id'],
            include: [{ model: User, as: 'sender', attributes: ['userId', 'userName'] }],
          });
          replacementLastByChatId.set(cid, latestVisible ?? null);
        } catch (_) {
          replacementLastByChatId.set(cid, null);
        }
      }),
    );
  }

  const otherUserByChatId = new Map(
    otherParticipants
      .filter((row) => row.user)
      .map((row) => [Number(row.chat_id), row.user]),
  );
  const participantCountByChatId = new Map(
    (Array.isArray(participantCountRows) ? participantCountRows : []).map((row) => [
      Number(row.chat_id),
      Number(row.member_count) || 0,
    ]),
  );

  const result = entries.map(({ p, chat }) => {
    const lastId = Number(chat.last_message_id);
    const visibleLast = !lastId
      ? null
      : deletedLastMessageIds.has(lastId)
        ? (replacementLastByChatId.get(Number(chat.id)) ?? null)
        : (lastMessageById.get(lastId) ?? null);
    return {
      ...chat,
      participant_count: participantCountByChatId.get(Number(chat.id)) ?? null,
      unread_count:      p.unread_count,
      is_pinned_by_me:   p.is_pinned,
      is_muted:          p.is_muted,
      muted_until:       p.muted_until,
      nickname:          p.nickname,
      last_message:      visibleLast,
      other_user: chat.chat_type === 'one_to_one'
        ? (otherUserByChatId.get(Number(chat.id)) ?? null)
        : null,
    };
  });

  // Overlay live Redis/socket online presence onto one_to_one other_user profiles
  const otherUserIds = result
    .map((c) => Number(c.other_user?.userId))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (otherUserIds.length > 0) {
    let liveFlags = new Map();
    try {
      liveFlags = await getOnlineFlagsForPush(otherUserIds);
    } catch (_) {}

    for (const item of result) {
      const uid = Number(item.other_user?.userId);
      if (!uid) continue;
      const isLiveOnline = isUserOnlineLocal(uid) || liveFlags.get(uid) === true;
      const plainOther = typeof item.other_user.toJSON === 'function'
        ? item.other_user.toJSON()
        : { ...item.other_user };
      if (plainOther.profile && typeof plainOther.profile === 'object') {
        plainOther.profile = { ...plainOther.profile, is_online: isLiveOnline };
      } else {
        plainOther.is_online = isLiveOnline;
      }
      item.other_user = plainOther;
    }
  }

  // Sort: pinned first, then by last_message_at
  return result.sort((a, b) => {
    if (a.is_pinned_by_me !== b.is_pinned_by_me) return b.is_pinned_by_me ? 1 : -1;
    return new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0);
  });
};

const hydrateOneToOneChat = async (chatRecord, targetUserId) => {
  const plainChat = typeof chatRecord?.toJSON === 'function'
    ? chatRecord.toJSON()
    : { ...chatRecord };

  let plainOther = null;
  if (targetUserId) {
    const targetUser = await User.findOne({
      where: { userId: targetUserId, is_deleted: false },
      attributes: ['userId', 'userName', 'phone'],
      include: [
        {
          model: UserProfile,
          as: 'profile',
          attributes: ['fullName', 'avatarUrl', 'is_online', 'last_seen'],
          required: false,
        },
      ],
    });
    if (targetUser) {
      plainOther = typeof targetUser.toJSON === 'function'
        ? targetUser.toJSON()
        : { ...targetUser };
      let isLiveOnline = isUserOnlineLocal(Number(targetUserId));
      try {
        const flags = await getOnlineFlagsForPush([Number(targetUserId)]);
        if (flags.get(Number(targetUserId)) === true) {
          isLiveOnline = true;
        }
      } catch (_) {}
      if (plainOther.profile && typeof plainOther.profile === 'object') {
        plainOther.profile = { ...plainOther.profile, is_online: isLiveOnline };
      } else {
        plainOther.is_online = isLiveOnline;
      }
    }
  }

  return {
    ...plainChat,
    participant_count: 2,
    other_user: plainOther,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. Get or Create One-to-One Chat
//    Idempotent — returns existing chat if one already exists between two users.
// ─────────────────────────────────────────────────────────────────────────────
export const getOrCreateOneToOneChat = async ({ userId, targetUserId, created_by }) => {
  // Find all 1:1 chats containing userId (including previously deleted-for-me chats
  // so reopening a deleted 1:1 chat reactivates the canonical room cleanly instead
  // of creating a duplicate chat).
  const myParticipations = await ChatParticipant.findAll({
    where: { user_id: userId },
    attributes: ['id', 'chat_id', 'is_deleted'],
  });

  if (myParticipations.length > 0) {
    const myByChatId = new Map(myParticipations.map((p) => [Number(p.chat_id), p]));
    const chatIds = myParticipations.map((p) => p.chat_id);
    const targetParticipation = await ChatParticipant.findOne({
      where: { user_id: targetUserId, chat_id: chatIds },
      include: [
        {
          model: Chat,
          as: 'chat',
          where: { chat_type: 'one_to_one', is_deleted: false },
          required: true,
        },
      ],
    });

    if (targetParticipation?.chat) {
      const mine = myByChatId.get(Number(targetParticipation.chat.id));
      if (mine?.is_deleted) {
        await ChatParticipant.update(
          {
            is_deleted: false,
            is_active: true,
            deletedRemarks: null,
            unread_count: 0,
            is_pinned: false,
            updated_by: userId,
            updatedAt: new Date(),
          },
          { where: { id: mine.id } },
        );
      }
      if (targetParticipation.is_deleted) {
        await targetParticipation.update({
          is_deleted: false,
          is_active: true,
          deletedRemarks: null,
          updated_by: userId,
          updatedAt: new Date(),
        });
      }
      return {
        chat: await hydrateOneToOneChat(targetParticipation.chat, targetUserId),
        created: false,
      };
    }
  }

  // Create new one_to_one chat inside a transaction
  const createdChat = await sequelize.transaction(async (t) => {
    const chat = await Chat.create(
      { chat_type: 'one_to_one', created_by },
      { transaction: t }
    );
    await ChatParticipant.bulkCreate(
      [
        { chat_id: chat.id, user_id: userId,       role: 'member', created_by },
        { chat_id: chat.id, user_id: targetUserId, role: 'member', created_by },
      ],
      { transaction: t }
    );
    return chat;
  });

  return {
    chat: await hydrateOneToOneChat(createdChat, targetUserId),
    created: true,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. Create Group Chat
// ─────────────────────────────────────────────────────────────────────────────
export const createGroupChat = async ({ name, description, avatar_url, participantIds, created_by }) => {
  if (!name)                             throw new Error('Group name is required');
  if (!participantIds?.length)           throw new Error('At least one participant is required');

  return await sequelize.transaction(async (t) => {
    const chat = await Chat.create(
      { chat_type: 'group', name, description, avatar_url, created_by },
      { transaction: t }
    );

    const allIds = [...new Set([created_by, ...participantIds])];
    await ChatParticipant.bulkCreate(
      allIds.map((uid) => ({
        chat_id: chat.id,
        user_id: uid,
        role:    uid === created_by ? 'admin' : 'member',
        created_by,
      })),
      { transaction: t }
    );
    return chat;
  });
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. Mute / Unmute Chat (per participant)
// ─────────────────────────────────────────────────────────────────────────────
export const muteChat = async ({ chatId, userId, is_muted, muted_until }) => {
  const participant = await ChatParticipant.findOne({
    where: { chat_id: chatId, user_id: userId, is_deleted: false },
  });
  if (!participant) throw new Error('You are not a participant of this chat');
  return await participant.update({ is_muted, muted_until: muted_until || null });
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. Pin / Unpin Chat (per participant)
// ─────────────────────────────────────────────────────────────────────────────
export const pinChat = async ({ chatId, userId, is_pinned }) => {
  const participant = await ChatParticipant.findOne({
    where: { chat_id: chatId, user_id: userId, is_deleted: false },
  });
  if (!participant) throw new Error('You are not a participant of this chat');
  return await participant.update({ is_pinned });
};

// ─────────────────────────────────────────────────────────────────────────────
// 6. Upload Attachment (Multipart → local storage, returns url + metadata)
//    In production swap fs/path logic with Cloudinary / AWS S3 SDK calls.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Best-effort zero-dependency audio duration extractor for MP4/M4A voice notes.
 * Reads `moov -> mvhd/mdhd` and sums fragmented `moof -> traf -> trun` sample
 * durations (required for Chrome Web MediaRecorder fMP4 recordings where `mvhd`
 * duration is 0).
 */
export const extractAudioDurationMs = (filePath, mimeType = '') => {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const ext = path.extname(filePath).toLowerCase();
    const isMp4Audio =
      ext === '.m4a' ||
      mimeType.includes('mp4') ||
      mimeType.includes('m4a') ||
      mimeType.includes('aac');
    if (!isMp4Audio) return null;

    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 30 * 1024 * 1024) return null;
    const buf = fs.readFileSync(filePath);

    let mvhdMs = 0;
    const mvhdIdx = buf.indexOf('mvhd');
    if (mvhdIdx !== -1 && mvhdIdx + 28 < buf.length) {
      const version = buf[mvhdIdx + 4];
      const ts = version === 1 && mvhdIdx + 36 < buf.length
        ? buf.readUInt32BE(mvhdIdx + 24)
        : buf.readUInt32BE(mvhdIdx + 16);
      const dur = version === 1 && mvhdIdx + 36 < buf.length
        ? Number(buf.readBigUInt64BE(mvhdIdx + 28))
        : buf.readUInt32BE(mvhdIdx + 20);
      if (ts > 0 && dur > 0) {
        mvhdMs = Math.round((dur / ts) * 1000);
      }
    }

    let mdTimescale = 48000;
    let mdhdMs = 0;
    const mdhdIdx = buf.indexOf('mdhd');
    if (mdhdIdx !== -1 && mdhdIdx + 28 < buf.length) {
      const mdVer = buf[mdhdIdx + 4];
      const ts = mdVer === 1 && mdhdIdx + 36 < buf.length
        ? buf.readUInt32BE(mdhdIdx + 24)
        : buf.readUInt32BE(mdhdIdx + 16);
      const dur = mdVer === 1 && mdhdIdx + 36 < buf.length
        ? Number(buf.readBigUInt64BE(mdhdIdx + 28))
        : buf.readUInt32BE(mdhdIdx + 20);
      if (ts > 0) mdTimescale = ts;
      if (ts > 0 && dur > 0) mdhdMs = Math.round((dur / ts) * 1000);
    }

    // Sum fragmented MP4 moof -> trun sample durations when present
    let fragmentDur = 0;
    let off = 0;
    while (off + 8 <= buf.length) {
      let boxSize = buf.readUInt32BE(off);
      const boxType = buf.subarray(off + 4, off + 8).toString('latin1');
      if (boxSize === 0) boxSize = buf.length - off;
      if (boxSize < 8 || off + boxSize > buf.length) break;

      if (boxType === 'moof') {
        const boxEnd = off + boxSize;
        const tfhdIdx = buf.indexOf('tfhd', off);
        let defaultSampleDuration = 1024;
        if (tfhdIdx !== -1 && tfhdIdx + 12 < boxEnd) {
          const tfhdFlags = buf.readUInt32BE(tfhdIdx + 4) & 0xffffff;
          let tp = tfhdIdx + 12;
          if (tfhdFlags & 0x0001) tp += 8; // base_data_offset
          if (tfhdFlags & 0x0002) tp += 4; // sample_description_index
          if ((tfhdFlags & 0x0008) && tp + 4 <= boxEnd) {
            defaultSampleDuration = buf.readUInt32BE(tp);
          }
        }
        let searchFrom = off + 8;
        while (searchFrom < boxEnd) {
          const trunIdx = buf.indexOf('trun', searchFrom);
          if (trunIdx === -1 || trunIdx + 12 > boxEnd) break;
          const trunFlags = buf.readUInt32BE(trunIdx + 4) & 0xffffff;
          const sampleCount = buf.readUInt32BE(trunIdx + 8);
          let p = trunIdx + 12;
          if (trunFlags & 0x0001) p += 4;
          if (trunFlags & 0x0004) p += 4;
          const hasSampleDur = (trunFlags & 0x0100) !== 0;
          const hasSampleSize = (trunFlags & 0x0200) !== 0;
          const hasSampleFlags = (trunFlags & 0x0400) !== 0;
          const hasCompOffset = (trunFlags & 0x0800) !== 0;
          for (let i = 0; i < sampleCount; i++) {
            let sDur = defaultSampleDuration;
            if (hasSampleDur) {
              if (p + 4 > boxEnd) break;
              sDur = buf.readUInt32BE(p);
              p += 4;
            }
            if (hasSampleSize) p += 4;
            if (hasSampleFlags) p += 4;
            if (hasCompOffset) p += 4;
            fragmentDur += sDur;
          }
          searchFrom = Math.max(p, trunIdx + 12);
        }
      }
      off += boxSize;
    }

    const fragmentMs = fragmentDur > 0 && mdTimescale > 0
      ? Math.round((fragmentDur / mdTimescale) * 1000)
      : 0;

    const bestMs = Math.max(mvhdMs, fragmentMs, mdhdMs);
    return bestMs >= 200 ? bestMs : null;
  } catch {
    return null;
  }
};

export const saveUploadedAttachment = (file, clientDurationMs = null) => {
  if (!file) throw new Error('No file uploaded');

  const ext      = path.extname(file.originalname).toLowerCase();
  const mimeType = file.mimetype;

  // Derive message_type from MIME
  const message_type = file.messageType || (
    mimeType.startsWith('image/') ? 'image'
      : mimeType.startsWith('video/') ? 'video'
        : mimeType.startsWith('audio/') ? 'audio'
          : 'document'
  );

  // Ensure media_url is canonical live URL (https://api.smartgali.com/uploads/...)
  const media_url = normalizeMediaUrl(`/uploads/${file.filename}`);

  const parsedClientDurationMs = Number(clientDurationMs);
  const extractedMs = message_type === 'audio'
    ? extractAudioDurationMs(file.path, mimeType)
    : null;
  const resolvedDurationMs =
    Number.isFinite(parsedClientDurationMs) && parsedClientDurationMs > 0
      ? Math.round(parsedClientDurationMs)
      : extractedMs;

  const media_metadata = {
    file_name:     file.originalname,
    mime_type:     mimeType,
    size_bytes:    file.size,
    extension:     ext,
    sha256:        file.sha256,
    stored_name:   file.filename,
    // Legacy aliases remain during the mobile-client transition.
    original_name: file.originalname,
    file_size:     file.size,
    ...(resolvedDurationMs != null
      ? {
          duration_ms: resolvedDurationMs,
          duration: Number((resolvedDurationMs / 1000).toFixed(2)),
        }
      : {}),
  };

  return { media_url, media_metadata, message_type };
};

// ─────────────────────────────────────────────────────────────────────────────
// 7. Clear / Delete Chats FOR CURRENT USER ONLY (WhatsApp-style per-user)
// ─────────────────────────────────────────────────────────────────────────────
export const clearChatForUser = async ({ chatId, userId }) => {
  const numericChatId = Number(chatId);
  const participant = await ChatParticipant.findOne({
    where: { chat_id: numericChatId, user_id: userId, is_deleted: false },
  });
  if (!participant) {
    throw Object.assign(new Error('You are not a participant of this chat'), { statusCode: 403 });
  }

  let clearedCount = 0;
  await sequelize.transaction(async (transaction) => {
    const msgs = await Message.findAll({
      where: { chat_id: numericChatId, is_deleted: false },
      attributes: ['id'],
      raw: true,
      transaction,
    });
    if (msgs.length > 0) {
      clearedCount = msgs.length;
      await MessageDeletion.bulkCreate(
        msgs.map((m) => ({
          message_id: m.id,
          user_id: userId,
          deleted_at: new Date(),
        })),
        { ignoreDuplicates: true, transaction },
      );
    }
    await participant.update(
      { unread_count: 0, updated_by: userId, updatedAt: new Date() },
      { transaction },
    );
  });

  try {
    getIO().to(`user:${userId}`).emit('chat:cleared', {
      chatId: numericChatId,
      scope: 'for_me',
    });
  } catch (_) {}

  return { chatId: numericChatId, clearedCount };
};

export const deleteChatsForUser = async ({ chatIds, userId }) => {
  const uniqueIds = [...new Set(
    (Array.isArray(chatIds) ? chatIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id) && id > 0),
  )];
  if (uniqueIds.length === 0) {
    throw Object.assign(new Error('Provide at least one chat ID to delete'), { statusCode: 400 });
  }

  const deletedChatIds = [];
  await sequelize.transaction(async (transaction) => {
    const participations = await ChatParticipant.findAll({
      where: { chat_id: uniqueIds, user_id: userId, is_deleted: false },
      transaction,
    });
    if (participations.length === 0) return;

    const validChatIds = participations.map((p) => Number(p.chat_id));
    deletedChatIds.push(...validChatIds);

    // Hide all messages up to this point for the deleting user so reopening the
    // conversation later starts clean while the other participant's history stays intact.
    const msgs = await Message.findAll({
      where: { chat_id: validChatIds, is_deleted: false },
      attributes: ['id'],
      raw: true,
      transaction,
    });
    if (msgs.length > 0) {
      await MessageDeletion.bulkCreate(
        msgs.map((m) => ({
          message_id: m.id,
          user_id: userId,
          deleted_at: new Date(),
        })),
        { ignoreDuplicates: true, transaction },
      );
    }

    await ChatParticipant.update(
      {
        is_deleted: true,
        is_active: false,
        unread_count: 0,
        is_pinned: false,
        deletedRemarks: 'Deleted by participant',
        updated_by: userId,
        updatedAt: new Date(),
      },
      { where: { id: participations.map((p) => p.id) }, transaction },
    );
  });

  if (deletedChatIds.length === 0) {
    throw Object.assign(new Error('No matching active chats found to delete'), { statusCode: 404 });
  }

  try {
    getIO().to(`user:${userId}`).emit('chat:deleted', {
      chatIds: deletedChatIds,
      scope: 'for_me',
    });
  } catch (_) {}

  return { deletedChatIds, count: deletedChatIds.length };
};

// ─────────────────────────────────────────────────────────────────────────────
// Legacy CRUD (kept for backward compatibility)
// ─────────────────────────────────────────────────────────────────────────────
export const createChat = async (chatData) => Chat.create(chatData);

export const getAllChats = async () =>
  Chat.findAll({
    where: { is_deleted: false },
    include: [
      { model: User,            as: 'creator',   attributes: ['userId', 'userName', 'profile_image'] },
      { model: Community,       as: 'community', attributes: ['communityId', 'communityName'] },
      { model: Event,           as: 'event',     attributes: ['id', 'title'] },
      { model: BusinessProfile, as: 'business',  attributes: ['id', 'business_name'] },
    ],
  });

export const getChatById = async (id) =>
  Chat.findOne({
    where: { id, is_deleted: false },
    include: [
      { model: User,            as: 'creator',   attributes: ['userId', 'userName', 'profile_image'] },
      { model: Community,       as: 'community', attributes: ['communityId', 'communityName'] },
      { model: Event,           as: 'event',     attributes: ['id', 'title'] },
      { model: BusinessProfile, as: 'business',  attributes: ['id', 'business_name'] },
    ],
  });

export const updateChat = async (id, updateData) => {
  const chat = await Chat.findOne({ where: { id, is_deleted: false } });
  if (!chat) return null;
  return await chat.update({ ...updateData, updatedAt: new Date() });
};

export const softDeleteChat = async (id, deletedRemarks, updated_by) => {
  const chat = await Chat.findOne({ where: { id, is_deleted: false } });
  if (!chat) return null;
  return await chat.update({ is_deleted: true, deletedRemarks, updated_by, updatedAt: new Date() });
};

export const bulkSoftDeleteChats = async (ids, deletedRemarks, updated_by) =>
  Chat.update(
    { is_deleted: true, deletedRemarks, updated_by, updatedAt: new Date() },
    { where: { id: ids, is_deleted: false } }
  );
