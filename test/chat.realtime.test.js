import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import env from '../src/config/env.js';
import sequelize from '../src/config/db.js';
import Message from '../src/modules/message/message.model.js';
import Chat from '../src/modules/chat/chat.model.js';
import ChatParticipant from '../src/modules/chat_participant/chat_participant.model.js';
import MessageReceipt from '../src/modules/message_receipt/message_receipt.model.js';
import OutboxEvent from '../src/modules/outbox/outbox_event.model.js';
import User from '../src/modules/user/user.model.js';
import BusinessProfile from '../src/modules/business_profile/business_profile.model.js';
import { sendMessage, sendMessageDeps } from '../src/modules/message/message.service.js';
import { processEvent, processorDeps } from '../src/modules/outbox/outbox.processor.js';
import { OUTBOX_EVENT_TYPES, OUTBOX_STATUS } from '../src/modules/outbox/outbox.events.js';
import { initSocket, isUserOnlineLocal, resetLocalPresenceMapForTests } from '../src/socket.js';
import { getMyChats } from '../src/modules/chat/chat.service.js';
import { presenceDeps } from '../src/infrastructure/presence/presence.js';

const makeMsg = (overrides = {}) => {
  const base = {
    id: 101,
    chat_id: 10,
    sender_id: 5,
    message: 'Live realtime ping',
    message_type: 'text',
    media_url: null,
    media_metadata: null,
    created_at: new Date('2026-12-09T08:00:00Z'),
    is_deleted: false,
    idempotency_key: null,
    ...overrides,
  };
  base.toJSON = () => ({ ...base });
  return base;
};

const connectSocketIoWs = (port, token) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const events = [];
    const ackCallbacks = new Map();
    let ackSeq = 1;
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error('Socket.IO WebSocket handshake timed out'));
      }
    }, 5000);

    ws.addEventListener('message', (msgEvent) => {
      const raw = String(msgEvent.data || '');
      if (raw === '2') {
        ws.send('3');
        return;
      }
      if (raw.startsWith('0')) {
        ws.send(`40${JSON.stringify({ token })}`);
        return;
      }
      if (raw.startsWith('40')) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({
            ws,
            events,
            emit: (event, payload) => {
              ws.send(`42${JSON.stringify([event, payload])}`);
            },
            emitAck: (event, payload) =>
              new Promise((resAck, rejAck) => {
                const id = ackSeq++;
                const ackTimer = setTimeout(() => {
                  ackCallbacks.delete(id);
                  rejAck(new Error(`Ack timed out for ${event}`));
                }, 4000);
                ackCallbacks.set(id, (resp) => {
                  clearTimeout(ackTimer);
                  resAck(resp);
                });
                ws.send(`42${id}${JSON.stringify([event, payload])}`);
              }),
            waitForEvent: (name, predicate = () => true, timeoutMs = 4000) =>
              new Promise((resEvt, rejEvt) => {
                const existing = events.find((e) => e.event === name && predicate(e.payload));
                if (existing) return resEvt(existing.payload);
                const started = Date.now();
                const iv = setInterval(() => {
                  const found = events.find((e) => e.event === name && predicate(e.payload));
                  if (found) {
                    clearInterval(iv);
                    resEvt(found.payload);
                  } else if (Date.now() - started > timeoutMs) {
                    clearInterval(iv);
                    rejEvt(new Error(`Timed out waiting for event ${name}`));
                  }
                }, 20);
              }),
          });
        }
        return;
      }
      if (raw.startsWith('43')) {
        const match = /^43(\d+)([\s\S]+)$/.exec(raw);
        if (match) {
          const ackId = Number(match[1]);
          const parsed = JSON.parse(match[2]);
          const cb = ackCallbacks.get(ackId);
          if (cb) {
            ackCallbacks.delete(ackId);
            cb(Array.isArray(parsed) ? parsed[0] : parsed);
          }
        }
        return;
      }
      if (raw.startsWith('42')) {
        const parsed = JSON.parse(raw.slice(2));
        if (Array.isArray(parsed) && parsed.length >= 1) {
          events.push({ event: parsed[0], payload: parsed[1] });
        }
      }
    });

    ws.addEventListener('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error('WebSocket connection error'));
      }
    });
  });

test('sendMessage emits chat:message immediately to chat and user rooms even when fetchSockets rejects', async (t) => {
  const server = http.createServer();
  const io = initSocket(server);
  const emitted = [];

  t.mock.method(io, 'to', (roomOrRooms) => ({
    emit: (event, payload) => emitted.push({ roomOrRooms, event, payload }),
  }));
  t.mock.method(io, 'in', () => ({
    fetchSockets: async () => {
      throw new Error('Redis adapter fetchSockets timeout');
    },
  }));

  const msg = makeMsg({ id: 202 });
  let participantLookupCount = 0;
  t.mock.method(Message, 'findOne', async () => null);
  t.mock.method(ChatParticipant, 'findAll', async () => {
    participantLookupCount += 1;
    // TX receipt lookup (1) + direct socket broadcast lookup (2); skip background push lookup (3+)
    return participantLookupCount <= 2 ? [{ user_id: 9 }] : [];
  });
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(Message, 'create', async () => msg);
    t.mock.method(Chat, 'update', async () => [1]);
    t.mock.method(ChatParticipant, 'increment', async () => []);
    t.mock.method(MessageReceipt, 'bulkCreate', async () => []);
    t.mock.method(OutboxEvent, 'create', async () => ({ id: 88, status: OUTBOX_STATUS.PENDING }));
    return cb({});
  });
  t.mock.method(Message, 'findByPk', async () => msg);
  t.mock.method(sendMessageDeps, 'publishOutboxEvent', async () => ({ ok: true }));

  try {
    const result = await sendMessage({
      chat_id: 10,
      sender_id: 5,
      message: 'Live realtime ping',
    });
    // Allow microtasks from fire-and-forget push check to drain before mocks restore.
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(result.message.id, 202);
    const liveEvent = emitted.find((e) => e.event === 'chat:message');
    assert.ok(liveEvent, 'chat:message must be emitted immediately despite fetchSockets failure');
    assert.ok(Array.isArray(liveEvent.roomOrRooms));
    assert.ok(liveEvent.roomOrRooms.includes('chat:10'));
    assert.ok(liveEvent.roomOrRooms.includes('user:5'));
    assert.ok(liveEvent.roomOrRooms.includes('user:9'));
    assert.ok(liveEvent.roomOrRooms.includes('user_9'));
    assert.equal(liveEvent.payload.message, 'Live realtime ping');
  } finally {
    await new Promise((resolve) => io.close(() => resolve())).catch(() => {});
  }
});

test('outbox processEvent broadcasts canonical + alias fields to chat room and non-sender user rooms', async (t) => {
  const row = {
    id: 600,
    event_type: OUTBOX_EVENT_TYPES.MESSAGE_CREATED,
    aggregate_type: 'message',
    aggregate_id: 303,
    payload: {
      messageId: 303,
      chatId: 10,
      senderId: 5,
      senderName: 'Asha',
      content: 'Outbox fallback msg',
      messageType: 'text',
    },
    status: OUTBOX_STATUS.PENDING,
    attempts: 0,
    available_at: new Date(),
    created_at: new Date('2026-12-09T08:01:00Z'),
    save: async function save() { return this; },
  };
  const emitted = [];
  const fakeIo = {
    to: (room) => ({
      emit: (event, payload) => emitted.push({ room, event, payload }),
    }),
  };

  t.mock.method(OutboxEvent, 'findByPk', async () => row);
  t.mock.method(ChatParticipant, 'findAll', async () => [
    { user_id: 5 },
    { user_id: 9 },
  ]);
  const prevPush = processorDeps.handleMessageCreatedPush;
  processorDeps.handleMessageCreatedPush = async () => ({ skipped: true });

  try {
    const res = await processEvent(row, { io: fakeIo });
    assert.equal(res.ok, true);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].room, 'chat:10');
    assert.equal(emitted[0].event, 'chat:message');
    assert.equal(emitted[0].payload.id, 303);
    assert.equal(emitted[0].payload.message, 'Outbox fallback msg');
    assert.equal(emitted[0].payload.sender_id, 5);
    assert.equal(emitted[0].payload.chat_id, 10);
    assert.deepEqual(emitted[1].room, ['user:9', 'user_9']);
  } finally {
    processorDeps.handleMessageCreatedPush = prevPush;
  }
});

test('socket server delivers simultaneous presence, batch check, auto-joined chat:typing, and disconnect typing clear', async (t) => {
  resetLocalPresenceMapForTests();

  const memRedis = new Map();
  const prevDeps = { ...presenceDeps };
  presenceDeps.isRedisAvailable = () => true;
  presenceDeps.cacheGet = async (k) => memRedis.get(k) ?? null;
  presenceDeps.cacheSet = async (k, v) => { memRedis.set(k, v); };
  presenceDeps.cacheDel = async (k) => { memRedis.delete(k); };
  presenceDeps.updateProfile = async () => [1];

  const users = new Map([
    [101, { userId: 101, userName: 'UserA', status: 'active' }],
    [102, { userId: 102, userName: 'UserB', status: 'active' }],
  ]);
  t.mock.method(User, 'findOne', async (opts) => users.get(Number(opts?.where?.userId)) || null);
  t.mock.method(BusinessProfile, 'findAll', async () => []);
  t.mock.method(MessageReceipt, 'findAll', async () => []);
  t.mock.method(ChatParticipant, 'findAll', async () => [{ user_id: 101 }, { user_id: 102 }]);

  const server = http.createServer();
  const io = initSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const secret = env.jwt?.secret || env.JWT_SECRET || process.env.JWT_SECRET;
  const tokenA = jwt.sign({ id: 101, userId: 101 }, secret, { expiresIn: '1h' });
  const tokenB = jwt.sign({ id: 102, userId: 102 }, secret, { expiresIn: '1h' });

  let clientA;
  let clientB;
  try {
    [clientA, clientB] = await Promise.all([
      connectSocketIoWs(port, tokenA),
      connectSocketIoWs(port, tokenB),
    ]);

    assert.equal(isUserOnlineLocal(101), true);
    assert.equal(isUserOnlineLocal('101'), true);
    assert.equal(isUserOnlineLocal(102), true);

    const onlineAckA = await clientA.emitAck('user:online', { userId: 101 });
    assert.equal(onlineAckA.ok, true);

    const bSawAOnline = await clientB.waitForEvent('presence:online', (p) => Number(p?.userId) === 101);
    assert.equal(bSawAOnline.isOnline, true);

    const batchAck = await clientA.emitAck('presence:check-batch', { userIds: [101, 102, 999999] });
    assert.equal(batchAck.ok, true);
    assert.equal(batchAck.statuses['101'], true);
    assert.equal(batchAck.statuses['102'], true);
    assert.equal(batchAck.statuses['999999'], false);

    // Emit chat:typing from A WITHOUT prior user:join:chat; server should verify membership,
    // auto-join A to chat:55, and deliver typing indicator to B's user room immediately.
    clientA.emit('chat:typing', { chatId: 55, isTyping: true });
    const bSawTyping = await clientB.waitForEvent(
      'chat:typing',
      (p) => Number(p?.chatId) === 55 && Number(p?.userId) === 101 && p?.isTyping === true,
    );
    assert.equal(bSawTyping.isTyping, true);

    clientA.ws.close();
    const bSawTypingStop = await clientB.waitForEvent(
      'chat:typing',
      (p) => Number(p?.chatId) === 55 && Number(p?.userId) === 101 && p?.isTyping === false,
    );
    assert.equal(bSawTypingStop.isTyping, false);
    const bSawAOffline = await clientB.waitForEvent('presence:offline', (p) => Number(p?.userId) === 101);
    assert.equal(bSawAOffline.isOnline, false);
    assert.equal(isUserOnlineLocal(101), false);
  } finally {
    clientA?.ws?.close();
    clientB?.ws?.close();
    await new Promise((resolve) => io.close(() => resolve())).catch(() => {});
    Object.assign(presenceDeps, prevDeps);
    resetLocalPresenceMapForTests();
  }
});

test('getMyChats uses batched hydration, attaches participant_count, and overlays live presence onto last_seen profiles', async (t) => {
  const prevRedisAvail = presenceDeps.isRedisAvailable;
  const prevCacheGet = presenceDeps.cacheGet;
  presenceDeps.isRedisAvailable = () => true;
  presenceDeps.cacheGet = async (key) => (key.endsWith(':77') ? { userId: '77' } : null);

  let chatParticipantCalls = 0;
  t.mock.method(ChatParticipant, 'findAll', async (opts = {}) => {
    chatParticipantCalls += 1;
    if (opts.raw === true) {
      return [
        { chat_id: 1, member_count: 2 },
        { chat_id: 2, member_count: 8 },
      ];
    }
    if (Array.isArray(opts.include) && opts.include.some((inc) => inc.as === 'chat')) {
      return [
        {
          unread_count: 2,
          is_pinned: false,
          is_muted: false,
          muted_until: null,
          nickname: null,
          chat: {
            id: 1,
            chat_type: 'one_to_one',
            last_message_id: 11,
            last_message_at: '2026-12-09T08:10:00Z',
            toJSON() {
              return { ...this };
            },
          },
        },
        {
          unread_count: 0,
          is_pinned: true,
          is_muted: false,
          muted_until: null,
          nickname: null,
          chat: {
            id: 2,
            chat_type: 'group',
            name: 'Society Core',
            last_message_id: null,
            last_message_at: '2026-12-09T07:00:00Z',
            toJSON() {
              return { ...this };
            },
          },
        },
      ];
    }
    return [
      {
        chat_id: 1,
        user: {
          userId: 77,
          userName: 'Meera',
          phone: '+919999999999',
          profile: {
            fullName: 'Meera',
            avatarUrl: null,
            is_online: false,
            last_seen: '2026-12-09T08:05:00Z',
          },
        },
      },
    ];
  });
  t.mock.method(Message, 'findAll', async () => [
    { id: 11, message: 'Batched last msg', message_type: 'text', sender_id: 77 },
  ]);

  try {
    const chats = await getMyChats(5);
    assert.equal(chats.length, 2);
    // Pinned group chat first
    assert.equal(chats[0].id, 2);
    assert.equal(chats[0].participant_count, 8);
    assert.equal(chats[0].other_user, null);
    // 1:1 chat second with Redis presence overriding stale DB is_online=false
    assert.equal(chats[1].id, 1);
    assert.equal(chats[1].participant_count, 2);
    assert.equal(chats[1].last_message.message, 'Batched last msg');
    assert.equal(chats[1].other_user.profile.is_online, true);
    assert.equal(chats[1].other_user.profile.last_seen, '2026-12-09T08:05:00Z');
    assert.equal(chatParticipantCalls, 3);
  } finally {
    presenceDeps.isRedisAvailable = prevRedisAvail;
    presenceDeps.cacheGet = prevCacheGet;
  }
});
