import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emailDeps,
  resetTransporter,
  sendOtpEmail,
  sendSupportTicketEmail,
} from '../src/utils/emailService.js';
import { parseDbTimestampMs } from '../src/utils/date.util.js';
import User from '../src/modules/user/user.model.js';
import PendingSignup from '../src/modules/auth/pending_signup.model.js';
import { signup } from '../src/modules/auth/auth.service.js';

const withEnv = async (overrides, fn) => {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetTransporter();
  }
};

test('sendOtpEmail includes purpose-specific signup subject and copy without emoji', async () => {
  const sent = [];
  const origCreate = emailDeps.createTransporter;
  emailDeps.createTransporter = () => ({
    sendMail: async (opts) => {
      sent.push(opts);
      return { accepted: [opts.to], messageId: '<msg-1@nighwantech.com>', response: '250 OK' };
    },
  });

  try {
    await withEnv({
      NODE_ENV: 'production',
      EMAIL_HOST: 'smtp.hostinger.com',
      EMAIL_PORT: '465',
      EMAIL_USER: 'support@nighwantech.com',
      EMAIL_PASS: 'secret',
    }, async () => {
      resetTransporter();
      await sendOtpEmail('user@gmail.com', '654321', { purpose: 'signup' });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].subject, 'Your SmartGali Signup Verification Code');
      assert.match(sent[0].from, /^"SmartGali" <support@nighwantech\.com>$/);
      assert.match(sent[0].html, /verify your email and complete your signup/);
      assert.match(sent[0].text, /654321/);
    });
  } finally {
    emailDeps.createTransporter = origCreate;
    resetTransporter();
  }
});

test('sendOtpEmail propagates SMTP failures in development when real SMTP is configured', async () => {
  const origCreate = emailDeps.createTransporter;
  emailDeps.createTransporter = () => ({
    sendMail: async () => {
      const err = new Error('535 Authentication failed');
      err.code = 'EAUTH';
      throw err;
    },
  });

  try {
    await withEnv({
      NODE_ENV: 'development',
      ALLOW_DEV_OTP_FALLBACK: undefined,
      EMAIL_HOST: 'smtp.hostinger.com',
      EMAIL_PORT: '465',
      EMAIL_USER: 'support@nighwantech.com',
      EMAIL_PASS: 'wrong-pass',
    }, async () => {
      resetTransporter();
      await assert.rejects(
        sendOtpEmail('user@gmail.com', '112233', { purpose: 'signup' }),
        (err) => err.statusCode === 503 && /Failed to send OTP email/.test(err.message),
      );
    });
  } finally {
    emailDeps.createTransporter = origCreate;
    resetTransporter();
  }
});

test('sendOtpEmail falls back from port 465 to 587 on retryable socket failure', async () => {
  const portsTried = [];
  const origCreate = emailDeps.createTransporter;
  emailDeps.createTransporter = (portOverride) => {
    const effectivePort = portOverride ?? Number(process.env.EMAIL_PORT || 465);
    portsTried.push(effectivePort);
    return {
      sendMail: async (opts) => {
        if (effectivePort === 465) {
          const err = new Error('Connection timed out');
          err.code = 'ETIMEDOUT';
          throw err;
        }
        return { accepted: [opts.to], messageId: '<msg-587@nighwantech.com>', response: '250 OK' };
      },
    };
  };

  try {
    await withEnv({
      NODE_ENV: 'production',
      EMAIL_HOST: 'smtp.hostinger.com',
      EMAIL_PORT: '465',
      EMAIL_USER: 'support@nighwantech.com',
      EMAIL_PASS: 'secret',
    }, async () => {
      resetTransporter();
      const info = await sendOtpEmail('user@gmail.com', '998877', { purpose: 'signup' });
      assert.deepEqual(portsTried, [465, 587]);
      assert.equal(info.messageId, '<msg-587@nighwantech.com>');
    });
  } finally {
    emailDeps.createTransporter = origCreate;
    resetTransporter();
  }
});

test('sendSupportTicketEmail escapes HTML payloads to prevent XSS', async () => {
  const sent = [];
  const origCreate = emailDeps.createTransporter;
  emailDeps.createTransporter = () => ({
    sendMail: async (opts) => {
      sent.push(opts);
      return { accepted: [opts.to], messageId: '<ticket@nighwantech.com>' };
    },
  });

  try {
    await withEnv({
      NODE_ENV: 'production',
      EMAIL_HOST: 'smtp.hostinger.com',
      EMAIL_PORT: '465',
      EMAIL_USER: 'support@nighwantech.com',
      EMAIL_PASS: 'secret',
    }, async () => {
      resetTransporter();
      await sendSupportTicketEmail({
        ticket: { id: 9, category: '<img src=x>', description: '<script>alert(1)</script>' },
        user: { userName: '<b>Rohan</b>', phone: '7013857687', email: 'rohan@gmail.com' },
      });
      assert.equal(sent.length, 2);
      assert.doesNotMatch(sent[0].html, /<script>alert\(1\)<\/script>/);
      assert.match(sent[0].html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.match(sent[1].html, /&lt;b&gt;Rohan&lt;\/b&gt;/);
    });
  } finally {
    emailDeps.createTransporter = origCreate;
    resetTransporter();
  }
});

test('parseDbTimestampMs interprets IST dateStrings identically in UTC and IST', () => {
  const prevTz = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Kolkata';
    const istMs = parseDbTimestampMs('2026-11-30 17:01:33');
    process.env.TZ = 'UTC';
    const utcMs = parseDbTimestampMs('2026-11-30 17:01:33');
    assert.equal(istMs, utcMs);
    assert.equal(new Date(utcMs).toISOString(), '2026-11-30T11:31:33.000Z');
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test('signup enforces 30-second cooldown per email even with MySQL IST strings under UTC', async () => {
  const prevTz = process.env.TZ;
  const origUserFindOne = User.findOne;
  const origPendingFindOne = PendingSignup.findOne;
  process.env.TZ = 'UTC';

  // Format a timestamp 10 seconds ago in IST (+05:30), mimicking mysql2 dateStrings: true
  const tenSecAgoIst = new Date(Date.now() - 10_000 + 5.5 * 3600 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');

  User.findOne = async () => null;
  PendingSignup.findOne = async () => ({ id: 'p-1', created_at: tenSecAgoIst });

  try {
    await assert.rejects(
      signup({ name: 'Rohan', mobile: '7013857687', email: 'rohan@gmail.com' }),
      (err) => err.statusCode === 429 && /Please wait \d+ seconds/.test(err.message),
    );
  } finally {
    User.findOne = origUserFindOne;
    PendingSignup.findOne = origPendingFindOne;
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});
