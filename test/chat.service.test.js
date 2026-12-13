import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sequelize from '../src/config/db.js';
import Chat from '../src/modules/chat/chat.model.js';
import ChatParticipant from '../src/modules/chat_participant/chat_participant.model.js';
import Message from '../src/modules/message/message.model.js';
import MessageDeletion from '../src/modules/message_deletion/message_deletion.model.js';
import {
  clearChatForUser,
  createGroupChat,
  deleteChatsForUser,
  extractAudioDurationMs,
  muteChat,
  pinChat,
} from '../src/modules/chat/chat.service.js';
import { bulkDeleteMessages } from '../src/modules/message/message.service.js';

// ===========================================================================
// createGroupChat — validation
// ===========================================================================
test('createGroupChat rejects missing name', async () => {
  await assert.rejects(
    createGroupChat({ name: '', participantIds: [2], created_by: 1 }),
    /Group name is required/
  );
});

test('createGroupChat rejects null name', async () => {
  await assert.rejects(
    createGroupChat({ name: null, participantIds: [2], created_by: 1 }),
    /Group name is required/
  );
});

test('createGroupChat rejects empty participants', async () => {
  await assert.rejects(
    createGroupChat({ name: 'Test Group', participantIds: [], created_by: 1 }),
    /At least one participant is required/
  );
});

test('createGroupChat rejects null participants', async () => {
  await assert.rejects(
    createGroupChat({ name: 'Test Group', participantIds: null, created_by: 1 }),
    /At least one participant is required/
  );
});

test('createGroupChat creates group inside a transaction', async (t) => {
  const chat = { id: 10, chat_type: 'group', name: 'Testers' };
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(Chat, 'create', async () => chat);
    t.mock.method(ChatParticipant, 'bulkCreate', async (rows) => rows);
    return await cb({});
  });

  const result = await createGroupChat({
    name: 'Testers',
    participantIds: [2, 3],
    created_by: 1,
  });
  assert.equal(result.id, 10);
  assert.equal(result.chat_type, 'group');
});

test('createGroupChat deduplicates participants including creator', async (t) => {
  let bulkRows = [];
  const chat = { id: 11, chat_type: 'group', name: 'Dedupe Test' };
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(Chat, 'create', async () => chat);
    t.mock.method(ChatParticipant, 'bulkCreate', async (rows) => { bulkRows = rows; return rows; });
    return await cb({});
  });

  await createGroupChat({
    name: 'Dedupe Test',
    participantIds: [1, 2, 2],
    created_by: 1,
  });
  const ids = bulkRows.map((r) => r.user_id);
  assert.equal(ids.length, new Set(ids).size, 'Participant IDs must be unique');
});

test('createGroupChat assigns admin role to creator', async (t) => {
  let bulkRows = [];
  const chat = { id: 12, chat_type: 'group', name: 'Admin Test' };
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(Chat, 'create', async () => chat);
    t.mock.method(ChatParticipant, 'bulkCreate', async (rows) => { bulkRows = rows; return rows; });
    return await cb({});
  });

  await createGroupChat({
    name: 'Admin Test',
    participantIds: [2, 3],
    created_by: 1,
  });
  const creatorRow = bulkRows.find((r) => r.user_id === 1);
  const memberRow  = bulkRows.find((r) => r.user_id === 2);
  assert.equal(creatorRow?.role, 'admin');
  assert.equal(memberRow?.role, 'member');
});

// ===========================================================================
// muteChat
// ===========================================================================
test('muteChat mutes a participant notifications', async (t) => {
  const updated = {};
  const participant = {
    update: async (values) => { Object.assign(updated, values); return updated; },
  };
  t.mock.method(ChatParticipant, 'findOne', async () => participant);

  await muteChat({ chatId: 1, userId: 2, is_muted: true, muted_until: null });
  assert.equal(updated.is_muted, true);
  assert.equal(updated.muted_until, null);
});

test('muteChat unmutes with is_muted=false', async (t) => {
  const updated = {};
  const participant = {
    update: async (values) => { Object.assign(updated, values); return updated; },
  };
  t.mock.method(ChatParticipant, 'findOne', async () => participant);

  await muteChat({ chatId: 1, userId: 2, is_muted: false });
  assert.equal(updated.is_muted, false);
});

test('muteChat rejects if user is not a participant', async (t) => {
  t.mock.method(ChatParticipant, 'findOne', async () => null);
  await assert.rejects(
    muteChat({ chatId: 99, userId: 1, is_muted: true }),
    /not a participant/
  );
});

// ===========================================================================
// pinChat
// ===========================================================================
test('pinChat pins the chat for the user', async (t) => {
  const updated = {};
  const participant = {
    update: async (values) => { Object.assign(updated, values); return updated; },
  };
  t.mock.method(ChatParticipant, 'findOne', async () => participant);

  await pinChat({ chatId: 1, userId: 2, is_pinned: true });
  assert.equal(updated.is_pinned, true);
});

test('pinChat unpins the chat for the user', async (t) => {
  const updated = {};
  const participant = {
    update: async (values) => { Object.assign(updated, values); return updated; },
  };
  t.mock.method(ChatParticipant, 'findOne', async () => participant);

  await pinChat({ chatId: 1, userId: 2, is_pinned: false });
  assert.equal(updated.is_pinned, false);
});

test('pinChat rejects if user is not a participant', async (t) => {
  t.mock.method(ChatParticipant, 'findOne', async () => null);
  await assert.rejects(
    pinChat({ chatId: 99, userId: 1, is_pinned: true }),
    /not a participant/
  );
});

// ===========================================================================
// Enterprise Audio Duration Extraction + Per-User Clear / Delete Chats & Messages
// ===========================================================================
test('extractAudioDurationMs computes duration from fragmented MP4 moof/trun boxes', () => {
  // Build minimal valid fragmented MP4 buffer:
  // mdhd (timescale=48000, dur=0) + moof(tfhd + trun(2 samples @ 24000 ticks each = 1000ms))
  const mdhd = Buffer.alloc(32);
  mdhd.writeUInt32BE(32, 0);
  mdhd.write('mdhd', 4, 'latin1');
  mdhd[8] = 0;
  mdhd.writeUInt32BE(48000, 20); // index + 16 relative to 'mdhd' at offset 4 -> 4+16 = 20
  mdhd.writeUInt32BE(0, 24);

  const trun = Buffer.alloc(24);
  trun.writeUInt32BE(24, 0);
  trun.write('trun', 4, 'latin1');
  trun.writeUInt32BE(0x000100, 8); // flag: sample_duration_present
  trun.writeUInt32BE(2, 12); // sample_count = 2
  trun.writeUInt32BE(24000, 16);
  trun.writeUInt32BE(24000, 20);

  const moof = Buffer.alloc(8 + trun.length);
  moof.writeUInt32BE(moof.length, 0);
  moof.write('moof', 4, 'latin1');
  trun.copy(moof, 8);

  const tmpPath = path.join(os.tmpdir(), `sg_audio_test_${Date.now()}.m4a`);
  fs.writeFileSync(tmpPath, Buffer.concat([mdhd, moof]));
  try {
    const ms = extractAudioDurationMs(tmpPath, 'audio/mp4');
    assert.equal(ms, 1000);
  } finally {
    fs.unlinkSync(tmpPath);
  }
});

test('deleteChatsForUser hides prior messages in message_deletions and deletes only participant row', async (t) => {
  let deletedRows = [];
  let updatedWhere = null;
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(ChatParticipant, 'findAll', async () => [
      { id: 101, chat_id: 55 },
      { id: 102, chat_id: 56 },
    ]);
    t.mock.method(Message, 'findAll', async () => [{ id: 501 }, { id: 502 }]);
    t.mock.method(MessageDeletion, 'bulkCreate', async (rows) => {
      deletedRows = rows;
      return rows;
    });
    t.mock.method(ChatParticipant, 'update', async (_vals, opts) => {
      updatedWhere = opts.where;
      return [2];
    });
    return await cb({});
  });

  const res = await deleteChatsForUser({ chatIds: [55, 56, 55], userId: 391 });
  assert.deepEqual(res, { deletedChatIds: [55, 56], count: 2 });
  assert.equal(deletedRows.length, 2);
  assert.deepEqual(updatedWhere, { id: [101, 102] });
});

test('clearChatForUser hides chat messages for current user without touching participant is_deleted', async (t) => {
  let bulkRows = [];
  let participantUpdated = {};
  const participant = {
    update: async (vals) => {
      Object.assign(participantUpdated, vals);
      return vals;
    },
  };
  t.mock.method(ChatParticipant, 'findOne', async () => participant);
  t.mock.method(sequelize, 'transaction', async (cb) => {
    t.mock.method(Message, 'findAll', async () => [{ id: 801 }, { id: 802 }]);
    t.mock.method(MessageDeletion, 'bulkCreate', async (rows) => {
      bulkRows = rows;
      return rows;
    });
    return await cb({});
  });

  const res = await clearChatForUser({ chatId: 55, userId: 391 });
  assert.equal(res.clearedCount, 2);
  assert.equal(bulkRows.length, 2);
  assert.equal(participantUpdated.unread_count, 0);
});

test('bulkDeleteMessages (for_me) records MessageDeletion rows scoped to chatId', async (t) => {
  let bulkRows = [];
  t.mock.method(Message, 'findAll', async () => [
    { id: 11, sender_id: 391, chat_id: 55 },
    { id: 12, sender_id: 9616, chat_id: 55 },
  ]);
  t.mock.method(MessageDeletion, 'bulkCreate', async (rows) => {
    bulkRows = rows;
    return rows;
  });

  const res = await bulkDeleteMessages({
    chatId: 55,
    messageIds: [11, 12],
    userId: 391,
    scope: 'for_me',
  });
  assert.equal(res.count, 2);
  assert.deepEqual(res.deletedIds, [11, 12]);
  assert.deepEqual(bulkRows.map((r) => r.message_id), [11, 12]);
});
