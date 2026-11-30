// Per-user message rate-limit tests, in their own file so the limiter can
// run with a short window: env is read when the middleware module is first
// imported, and Vitest isolates modules per test file.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-bytes-long!';
process.env.BREVO_API_KEY = 'test-brevo-key';
process.env.BREVO_FROM = 'test@localkart.test';
process.env.NODE_ENV = 'test';
process.env.CAMPUS_NAME = 'GLA';
// Short window so the reset test waits ~3s of real time, not a minute.
process.env.MESSAGE_RATE_LIMIT_WINDOW_MS = '3000';

let mongo;
let mongoDbPath;
let app;
const sentCodes = [];
const realFetch = global.fetch;

const captureBrevoCode = async (url, options) => {
  if (String(url).includes('api.brevo.com')) {
    const body = JSON.parse(options.body);
    if (/verification code|password/i.test(body.subject || '')) {
      const match = /(\d{6})/.exec(body.textContent || '');
      if (match) sentCodes.push(match[1]);
    }
    return { ok: true, status: 201, text: async () => '{}', json: async () => ({}) };
  }
  return realFetch(url, options);
};

beforeAll(async () => {
  global.fetch = captureBrevoCode;
  mongoDbPath = await mkdtemp(path.join(os.tmpdir(), 'localkart-mongo-'));
  mongo = await MongoMemoryServer.create({ instance: { dbPath: mongoDbPath } });
  process.env.MONGO_URI = mongo.getUri();
  await mongoose.connect(process.env.MONGO_URI);
  ({ default: app } = await import('../app'));
}, 120000);

afterAll(async () => {
  global.fetch = realFetch;
  if (mongo) {
    await mongoose.disconnect().catch(() => {});
    await mongo.stop().catch(() => {});
  }
  if (mongoDbPath) await rm(mongoDbPath, { recursive: true, force: true }).catch(() => {});
});

const agentFor = async () => {
  const agent = request.agent(app);
  const csrf = await agent.get('/api/auth/csrf-token');
  return { agent, csrfToken: csrf.body.token };
};

const registerAndVerify = async (agent, csrfToken, email) => {
  const res = await agent.post('/api/auth/register')
    .set('X-CSRF-Token', csrfToken)
    .send({ name: 'Test User', email, password: 'Password@123', college: 'GLA University' });
  expect(res.status).toBe(200);
  const code = sentCodes[sentCodes.length - 1];
  expect(code).toMatch(/^\d{6}$/);
  const verified = await agent.post('/api/auth/verify-email')
    .set('X-CSRF-Token', csrfToken)
    .send({ email, code });
  expect(verified.status).toBe(201);
  return verified.body.user;
};

const sendMessage = (ctx, receiverId, productId, n) => ctx.agent.post('/api/messages')
  .set('X-CSRF-Token', ctx.csrfToken)
  .send({ receiver: receiverId, product: productId, content: `Rate limit message ${n}` });

describe('message rate limit', () => {
  let sellerCtx;
  let spammerCtx;
  let otherCtx;
  let productId;
  let sellerId;

  beforeAll(async () => {
    sellerCtx = await agentFor();
    await registerAndVerify(sellerCtx.agent, sellerCtx.csrfToken, 'rlseller@localkart.test');
    const created = await sellerCtx.agent.post('/api/products')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .field('title', 'Rate Limit Book')
      .field('description', 'A test textbook for the suite')
      .field('category', 'Books')
      .field('price', '100')
      .field('condition', 'Good')
      .field('location', 'Library');
    expect(created.status).toBe(201);
    productId = created.body.product._id;
    const listing = await request(app).get(`/api/products/${productId}`);
    sellerId = listing.body.seller._id;
    spammerCtx = await agentFor();
    await registerAndVerify(spammerCtx.agent, spammerCtx.csrfToken, 'rlspammer@localkart.test');
    otherCtx = await agentFor();
    await registerAndVerify(otherCtx.agent, otherCtx.csrfToken, 'rlother@localkart.test');
  });

  it('allows 30 messages a minute, then answers 429 with Retry-After', async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await sendMessage(spammerCtx, sellerId, productId, i);
      expect(res.status).toBe(201);
    }
    const blocked = await sendMessage(spammerCtx, sellerId, productId, 30);
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toBe('Too many messages, please wait a bit and try again.');
    expect(blocked.headers['retry-after']).toBeDefined();
  }, 30000);

  it('does not block a different user while one is limited', async () => {
    const res = await sendMessage(otherCtx, sellerId, productId, 0);
    expect(res.status).toBe(201);
  }, 15000);

  it('lets the limited user send again once the window passes', async () => {
    await new Promise((resolve) => { setTimeout(resolve, 3500); });
    const res = await sendMessage(spammerCtx, sellerId, productId, 99);
    expect(res.status).toBe(201);
  }, 15000);

  it('counts photo uploads toward the same per-user bucket', async () => {
    const uploaderCtx = await agentFor();
    await registerAndVerify(uploaderCtx.agent, uploaderCtx.csrfToken, 'rluploader@localkart.test');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    const uploaded = await uploaderCtx.agent.post('/api/messages/upload')
      .set('X-CSRF-Token', uploaderCtx.csrfToken)
      .attach('image', png, 'photo.png');
    expect(uploaded.status).toBe(201);
    for (let i = 0; i < 29; i += 1) {
      const res = await sendMessage(uploaderCtx, sellerId, productId, i);
      expect(res.status).toBe(201);
    }
    // 1 upload + 29 sends = 30 hits; the next send is over the limit.
    const blocked = await sendMessage(uploaderCtx, sellerId, productId, 29);
    expect(blocked.status).toBe(429);
    await rm(path.join(process.cwd(), 'uploads', uploaded.body.url.split('/').pop()), { force: true });
  }, 30000);
});
