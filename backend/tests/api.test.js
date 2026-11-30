// API tests against the real Express app + an in-memory MongoDB.
// Only the Brevo HTTP call is stubbed (global fetch) so the OTP code the
// controller generates can be read back from the request it would have sent.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient } from 'socket.io-client';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-bytes-long!';
process.env.BREVO_API_KEY = 'test-brevo-key';
process.env.BREVO_FROM = 'test@localkart.test';
process.env.NODE_ENV = 'test';
// Live parity: Render sets CAMPUS_NAME=GLA, so listings store college "GLA"
// while signup accepts "GLA University". Messaging must accept both.
process.env.CAMPUS_NAME = 'GLA';

let mongo;
let mongoDbPath;
let app;
const sentCodes = [];
const sentEmails = [];
const realFetch = global.fetch;

const captureBrevoCode = async (url, options) => {
  if (String(url).includes('api.brevo.com')) {
    const body = JSON.parse(options.body);
    sentEmails.push({ to: body.to?.[0]?.email, subject: body.subject, text: body.textContent });
    // Only OTP mail carries a code: a chat-alert body holds ObjectIds
    // and user text, which could contain a stray 6-digit run that would
    // poison the code the register helper reads back.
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
  // Explicit dbPath so afterAll can remove it even if create() throws:
  // the default /tmp path leaked ~200MB per failed run and filled this
  // VM's 512MB /tmp until mongod itself failed with fassert().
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

// One agent per user: cookies (session + CSRF) persist across its requests.
const agentFor = async () => {
  const agent = request.agent(app);
  const csrf = await agent.get('/api/auth/csrf-token');
  return { agent, csrfToken: csrf.body.token };
};

const registerAndVerify = async (agent, csrfToken, email) => {
  const res = await agent.post('/api/auth/register')
    .set('X-CSRF-Token', csrfToken)
    .send({ name: 'Test Seller', email, password: 'Password@123', college: 'GLA University' });
  expect(res.status).toBe(200);
  const code = sentCodes[sentCodes.length - 1];
  expect(code).toMatch(/^\d{6}$/);
  const verified = await agent.post('/api/auth/verify-email')
    .set('X-CSRF-Token', csrfToken)
    .send({ email, code });
  expect(verified.status).toBe(201);
  return verified.body.user;
};

const seedProducts = async (agent, csrfToken, sellerId, count) => {
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const res = await agent.post('/api/products')
      .set('X-CSRF-Token', csrfToken)
      .field('title', `Test Book ${i}`)
      .field('description', 'A test textbook for the suite')
      .field('category', 'Books')
      .field('price', String(100 + i))
      .field('condition', 'Good')
      .field('location', 'Library');
    expect(res.status).toBe(201);
    ids.push(res.body.product._id);
  }
  return ids;
};

describe('health', () => {
  it('returns ok', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.commit).toBe('string');
  });
});

describe('auth', () => {
  it('rejects signup with a weak password', async () => {
    const { agent, csrfToken } = await agentFor();
    const res = await agent.post('/api/auth/register')
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Weak', email: 'weak@localkart.test', password: 'short', college: 'GLA University' });
    expect(res.status).toBe(400);
  });

  it('rejects a mutation with no CSRF token', async () => {
    const res = await request(app).post('/api/auth/register')
      .send({ name: 'No Csrf', email: 'nocsrf@localkart.test', password: 'Password@123', college: 'GLA University' });
    expect(res.status).toBe(403);
  });

  it('registers, verifies the emailed OTP, then logs in', async () => {
    const { agent, csrfToken } = await agentFor();
    const user = await registerAndVerify(agent, csrfToken, 'seller@localkart.test');
    expect(user.email).toBe('seller@localkart.test');
    const login = await agent.post('/api/auth/login')
      .set('X-CSRF-Token', csrfToken)
      .send({ email: 'seller@localkart.test', password: 'Password@123' });
    expect(login.status).toBe(200);
  });

  it('rejects a wrong OTP with 400 and locks out after 5 wrong codes with 429', async () => {
    const { agent, csrfToken } = await agentFor();
    const res = await agent.post('/api/auth/register')
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Wrong Otp', email: 'wrongotp@localkart.test', password: 'Password@123', college: 'GLA University' });
    expect(res.status).toBe(200);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const bad = await agent.post('/api/auth/verify-email')
        .set('X-CSRF-Token', csrfToken)
        .send({ email: 'wrongotp@localkart.test', code: '000000' });
      expect(bad.status).toBe(400);
    }
    const locked = await agent.post('/api/auth/verify-email')
      .set('X-CSRF-Token', csrfToken)
      .send({ email: 'wrongotp@localkart.test', code: '000000' });
    expect(locked.status).toBe(429);
  });
});

describe('products', () => {
  let seller;
  let csrfToken;
  let ids = [];

  it('declares a compound index for the list filter (status + category + newest first)', async () => {
    // Assert on the declared schema index, not a live build: the
    // in-memory MongoDB on this VM's 512MB /tmp cannot build indexes
    // (MongoDB requires 500MB free disk). Atlas builds it on connect.
    const Product = mongoose.model('Product');
    const declared = Product.schema.indexes().map(([fields]) => JSON.stringify(fields));
    expect(declared).toContain(JSON.stringify({ status: 1, category: 1, createdAt: -1 }));
  });

  beforeAll(async () => {
    const ctx = await agentFor();
    seller = ctx;
    csrfToken = ctx.csrfToken;
    await registerAndVerify(ctx.agent, csrfToken, 'shop@localkart.test');
    ids = await seedProducts(ctx.agent, csrfToken, seller, 5);
  });

  it('lists products and filters by category', async () => {
    const res = await request(app).get('/api/products?category=Books');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThanOrEqual(5);
    expect(res.body.every((p) => p.category === 'Books')).toBe(true);
  });

  it('paginates: page 2 returns different items and reports the total', async () => {
    const page1 = await request(app).get('/api/products?page=1&limit=2');
    const page2 = await request(app).get('/api/products?page=2&limit=2');
    expect(page1.status).toBe(200);
    expect(page1.body.total).toBeGreaterThanOrEqual(5);
    expect(page1.body.products).toHaveLength(2);
    expect(page2.body.products).toHaveLength(2);
    const ids1 = page1.body.products.map((p) => p._id);
    const ids2 = page2.body.products.map((p) => p._id);
    expect(ids1.some((id) => ids2.includes(id))).toBe(false);
  });

  it('searches by q across title and description', async () => {
    const res = await request(app).get('/api/products?q=Test%20Book%203');
    expect(res.status).toBe(200);
    expect(res.body.products.some((p) => p.title === 'Test Book 3')).toBe(true);
    expect(res.body.products.every((p) => /test book 3/i.test(`${p.title} ${p.description}`))).toBe(true);
  });

  it('rejects creating a product with no title', async () => {
    const res = await seller.agent.post('/api/products')
      .set('X-CSRF-Token', csrfToken)
      .field('description', 'missing title')
      .field('category', 'Books')
      .field('price', '100');
    expect(res.status).toBe(400);
  });

  it('runs the sell flow: message, purchase request, seller confirms sold', async () => {
    const buyerCtx = await agentFor();
    await registerAndVerify(buyerCtx.agent, buyerCtx.csrfToken, 'buyer@localkart.test');
    const productId = ids[0];
    const listing = await request(app).get(`/api/products/${productId}`);
    const sellerId = listing.body.seller._id;
    const msg = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Hi, is this still available?' });
    expect(msg.status).toBe(201);
    const requested = await buyerCtx.agent.post(`/api/products/${productId}/purchase`)
      .set('X-CSRF-Token', buyerCtx.csrfToken);
    expect(requested.status).toBe(200);
    const confirmed = await seller.agent.post(`/api/products/${productId}/confirm-sale`)
      .set('X-CSRF-Token', csrfToken);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.product.status).toBe('sold');
  });
});

describe('messages', () => {
  // One shared seller + buyer + listing for this block: the auth
  // mutation limiter allows 30 auth mutations per 15 min per IP, and
  // every register+verify pair costs two — registering fresh users in
  // every test pushed the suite past it (realtime tests got 429).
  let sellerCtx;
  let buyerCtx;
  let buyer;
  let productId;
  let sellerId;

  beforeAll(async () => {
    sellerCtx = await agentFor();
    await registerAndVerify(sellerCtx.agent, sellerCtx.csrfToken, 'msgseller@localkart.test');
    [productId] = await seedProducts(sellerCtx.agent, sellerCtx.csrfToken, sellerCtx, 1);
    const listing = await request(app).get(`/api/products/${productId}`);
    sellerId = listing.body.seller._id;
    buyerCtx = await agentFor();
    buyer = await registerAndVerify(buyerCtx.agent, buyerCtx.csrfToken, 'msgbuyer@localkart.test');
  });

  it('requires login to list messages', async () => {
    const res = await request(app).get('/api/messages');
    expect(res.status).toBe(401);
  });

  it('allows a buyer whose college is a longer variation of the campus name', async () => {
    // Regression: signup accepts "GLA University" but listings store
    // college "GLA" (CAMPUS_NAME). Strict equality in sendMessage
    // rejected this with 403 "Messaging is limited to your campus marketplace".
    const listing = await request(app).get(`/api/products/${productId}`);
    expect(listing.body.college).toBe('GLA');
    const res = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Hi, is this still available?' });
    expect(res.status).toBe(201);
  });

  it('still blocks a buyer from a genuinely different campus', async () => {
    const outsiderCtx = await agentFor();
    await registerAndVerify(outsiderCtx.agent, outsiderCtx.csrfToken, 'outsider@localkart.test');
    await mongoose.model('User').updateOne({ email: 'outsider@localkart.test' }, { college: 'ABC Institute' });
    const res = await outsiderCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', outsiderCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Hi from another campus' });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Messaging is limited to your campus marketplace');
  });

  it('marks a conversation read for the recipient, and only for a participant', async () => {
    const sent = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Hi, still available?' });
    expect(sent.status).toBe(201);
    expect(sent.body.data.read).toBe(false);

    // The recipient (seller) marks the conversation read. The count is
    // however many buyer messages are still unread — the earlier test in
    // this block already sent one on the same shared listing.
    const before = await sellerCtx.agent.get(`/api/messages?product=${productId}`);
    const unreadCount = before.body.filter((message) => !message.read).length;
    expect(unreadCount).toBeGreaterThanOrEqual(1);
    const marked = await sellerCtx.agent.post('/api/messages/read')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .send({ product: productId, with: buyer.id });
    expect(marked.status).toBe(200);
    expect(marked.body.marked).toBe(unreadCount);
    const after = await sellerCtx.agent.get(`/api/messages?product=${productId}`);
    expect(after.body.every((message) => message.read)).toBe(true);
    // Marking again marks nothing — idempotent.
    const again = await sellerCtx.agent.post('/api/messages/read')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .send({ product: productId, with: buyer.id });
    expect(again.status).toBe(200);
    expect(again.body.marked).toBe(0);

    // A stranger who is not part of this conversation cannot mark it.
    const strangerCtx = await agentFor();
    await registerAndVerify(strangerCtx.agent, strangerCtx.csrfToken, 'readstranger@localkart.test');
    const denied = await strangerCtx.agent.post('/api/messages/read')
      .set('X-CSRF-Token', strangerCtx.csrfToken)
      .send({ product: productId, with: buyer.id });
    expect(denied.status).toBe(403);

    // Invalid ids are rejected.
    const bad = await sellerCtx.agent.post('/api/messages/read')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .send({ product: productId, with: 'not-an-id' });
    expect(bad.status).toBe(400);
  });

  it('counts only the logged-in user\'s unread messages', async () => {
    // The mark-read test above left the seller with nothing unread.
    const sellerBefore = await sellerCtx.agent.get('/api/messages/unread-count');
    expect(sellerBefore.status).toBe(200);
    const buyerBefore = await buyerCtx.agent.get('/api/messages/unread-count');
    expect(buyerBefore.status).toBe(200);

    const sent = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'One more question?' });
    expect(sent.status).toBe(201);

    // Only the receiver's count moves; the sender's does not.
    const sellerAfter = await sellerCtx.agent.get('/api/messages/unread-count');
    expect(sellerAfter.body.unread).toBe(sellerBefore.body.unread + 1);
    const buyerAfter = await buyerCtx.agent.get('/api/messages/unread-count');
    expect(buyerAfter.body.unread).toBe(buyerBefore.body.unread);

    // Read messages stop counting: marking read drops it back.
    const marked = await sellerCtx.agent.post('/api/messages/read')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .send({ product: productId, with: buyer.id });
    expect(marked.status).toBe(200);
    const sellerCleared = await sellerCtx.agent.get('/api/messages/unread-count');
    expect(sellerCleared.body.unread).toBe(sellerBefore.body.unread);
  });

  it('requires login for the unread count', async () => {
    const res = await request(app).get('/api/messages/unread-count');
    expect(res.status).toBe(401);
  });

  it('paginates a conversation: newest 50 first, older pages via before, hasMore in the header', async () => {
    // Seed straight through the model — 55 HTTP sends would only
    // re-test sendMessage, which already has its own tests.
    const Message = mongoose.model('Message');
    const seeded = [];
    for (let i = 0; i < 55; i += 1) {
      seeded.push({ sender: buyer.id, receiver: sellerId, product: productId, content: `Paged message ${i}` });
    }
    await Message.create(seeded);
    const total = await Message.countDocuments({ product: productId });
    expect(total).toBeGreaterThanOrEqual(55);

    // Default page: newest 50 in display order, hasMore true.
    const page1 = await buyerCtx.agent.get(`/api/messages?product=${productId}&with=${sellerId}`);
    expect(page1.status).toBe(200);
    expect(Array.isArray(page1.body)).toBe(true);
    expect(page1.body).toHaveLength(50);
    expect(page1.headers['x-has-more']).toBe('true');
    expect(page1.body[page1.body.length - 1].content).toBe('Paged message 54');
    expect(new Date(page1.body[0].createdAt) <= new Date(page1.body[49].createdAt)).toBe(true);

    // Second page: only messages older than the first page's oldest.
    const page1Ids = page1.body.map((message) => message._id);
    const page2 = await buyerCtx.agent.get(`/api/messages?product=${productId}&with=${sellerId}&before=${page1Ids[0]}`);
    expect(page2.status).toBe(200);
    expect(page2.headers['x-has-more']).toBe('false');
    expect(page2.body.length).toBe(total - 50);
    expect(page2.body.some((message) => page1Ids.includes(message._id))).toBe(false);

    // Explicit small limit: newest 2, hasMore true.
    const small = await buyerCtx.agent.get(`/api/messages?product=${productId}&with=${sellerId}&limit=2`);
    expect(small.status).toBe(200);
    expect(small.body).toHaveLength(2);
    expect(small.headers['x-has-more']).toBe('true');
    expect(small.body[1].content).toBe('Paged message 54');
  });

  it('rejects invalid pagination params with 400', async () => {
    const badLimit = await buyerCtx.agent.get(`/api/messages?product=${productId}&limit=0`);
    expect(badLimit.status).toBe(400);
    const hugeLimit = await buyerCtx.agent.get(`/api/messages?product=${productId}&limit=101`);
    expect(hugeLimit.status).toBe(400);
    const nanLimit = await buyerCtx.agent.get(`/api/messages?product=${productId}&limit=abc`);
    expect(nanLimit.status).toBe(400);
    const badBefore = await buyerCtx.agent.get(`/api/messages?product=${productId}&before=not-an-id`);
    expect(badBefore.status).toBe(400);
  });

  it('shares photos in chat: upload, image-only and text+photo sends, and rejects bad input', async () => {
    // A real 1x1 PNG through the real endpoint (no Cloudinary config in
    // tests, so the local /uploads URL comes back).
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    const uploaded = await buyerCtx.agent.post('/api/messages/upload')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .attach('image', png, 'photo.png');
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.url).toMatch(/^\/uploads\/[0-9a-f]{32}\.png$/);

    // Image-only message: no text needed.
    const photoOnly = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, image: uploaded.body.url });
    expect(photoOnly.status).toBe(201);
    expect(photoOnly.body.data.image).toBe(uploaded.body.url);

    // Text + photo together.
    const both = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Here is the photo', image: uploaded.body.url });
    expect(both.status).toBe(201);
    expect(both.body.data.content).toBe('Here is the photo');
    expect(both.body.data.image).toBe(uploaded.body.url);

    // Neither text nor photo.
    const empty = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId });
    expect(empty.status).toBe(400);

    // An arbitrary user-supplied URL is never trusted as a message image.
    const spoofed = await buyerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .send({ receiver: sellerId, product: productId, content: 'Look', image: 'https://evil.example/x.jpg' });
    expect(spoofed.status).toBe(400);

    // A non-image upload is rejected by the multer file filter.
    const notImage = await buyerCtx.agent.post('/api/messages/upload')
      .set('X-CSRF-Token', buyerCtx.csrfToken)
      .attach('image', Buffer.from('not an image'), 'note.txt');
    expect(notImage.status).toBe(400);

    // The seller-reply guard still applies to photo messages: on a fresh
    // listing the seller has never been contacted about, they cannot
    // start the conversation with a photo.
    const [freshProductId] = await seedProducts(sellerCtx.agent, sellerCtx.csrfToken, sellerCtx, 1);
    const sellerFirst = await sellerCtx.agent.post('/api/messages')
      .set('X-CSRF-Token', sellerCtx.csrfToken)
      .send({ receiver: buyer.id, product: freshProductId, image: uploaded.body.url });
    expect(sellerFirst.status).toBe(403);
    expect(sellerFirst.body.message).toBe('Only reply to a student who has contacted you about this listing');

    // The uploaded file lives under backend/uploads — remove it so the
    // test run leaves the tree clean.
    await rm(path.join(process.cwd(), 'uploads', uploaded.body.url.split('/').pop()), { force: true });
  });
});

describe('error handling', () => {
  it('returns clean JSON, never a stack trace, for a bad product id', async () => {
    const res = await request(app).get('/api/products/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Invalid product id');
    expect(JSON.stringify(res.body)).not.toContain('at ');
  });
});

describe('realtime messages', () => {
  let httpServer;
  let socketUrl;
  let createSocketServer;
  // Shared users + listing: the auth mutation limiter allows 30 auth
  // mutations per 15 min per IP, and every register+verify pair costs
  // two — registering fresh users per test pushed the suite past it.
  let seller;
  let buyer;
  let productId;

  beforeAll(async () => {
    ({ createSocketServer } = await import('../socket'));
    httpServer = http.createServer(app);
    app.set('socketIo', createSocketServer(httpServer));
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    socketUrl = `http://127.0.0.1:${httpServer.address().port}`;
    seller = await connectAs('rt-seller@localkart.test');
    buyer = await connectAs('rt-buyer@localkart.test');
    [productId] = await seedProducts(seller.agent, seller.csrfToken, seller.user, 1);
  });

  afterAll(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
  });

  // Registers a user and returns the agent plus its raw session cookie,
  // which a socket.io-client passes on the handshake like a browser would.
  const connectAs = async (email) => {
    const { agent, csrfToken } = await agentFor();
    const reg = await agent.post('/api/auth/register')
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Realtime User', email, password: 'Password@123', college: 'GLA University' });
    expect(reg.status).toBe(200);
    const code = sentCodes[sentCodes.length - 1];
    const verified = await agent.post('/api/auth/verify-email')
      .set('X-CSRF-Token', csrfToken)
      .send({ email, code });
    expect(verified.status).toBe(201);
    const cookie = (verified.headers['set-cookie'] || []).map((part) => part.split(';')[0]).join('; ');
    expect(cookie).toContain('lk_session=');
    return { agent, csrfToken, cookie, user: verified.body.user };
  };

  const waitFor = (socket, event, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event} within ${timeoutMs}ms`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });

  it('rejects a socket handshake with no session cookie', async () => {
    const socket = ioClient(socketUrl, { reconnection: false });
    const error = await waitFor(socket, 'connect_error');
    expect(error.message).toMatch(/unauthorized/i);
    socket.disconnect();
  }, 15000);

  it('delivers a new message to the receiver socket the moment it is sent', async () => {
    const listing = await request(app).get(`/api/products/${productId}`);
    const sellerSocket = ioClient(socketUrl, {
      reconnection: false,
      extraHeaders: { Cookie: seller.cookie },
    });
    await waitFor(sellerSocket, 'connect');
    const delivered = waitFor(sellerSocket, 'message:new');
    const res = await buyer.agent.post('/api/messages')
      .set('X-CSRF-Token', buyer.csrfToken)
      .send({ receiver: listing.body.seller._id, product: productId, content: 'Realtime hello' });
    expect(res.status).toBe(201);
    const message = await delivered;
    expect(message.content).toBe('Realtime hello');
    expect(String(message.product?._id || message.product)).toBe(productId);
    sellerSocket.disconnect();
  }, 15000);

  it('tells the sender live when the recipient reads the chat', async () => {
    const listing = await request(app).get(`/api/products/${productId}`);
    const buyerSocket = ioClient(socketUrl, {
      reconnection: false,
      extraHeaders: { Cookie: buyer.cookie },
    });
    try {
      await waitFor(buyerSocket, 'connect');
      const readEvent = waitFor(buyerSocket, 'message:read');
      const sent = await buyer.agent.post('/api/messages')
        .set('X-CSRF-Token', buyer.csrfToken)
        .send({ receiver: listing.body.seller._id, product: productId, content: 'Read receipt hello' });
      expect(sent.status).toBe(201);
      // However many buyer messages are still unread (the delivery test
      // already sent one on this shared listing) is how many get marked.
      const before = await seller.agent.get(`/api/messages?product=${productId}`);
      const unreadCount = before.body.filter((message) => !message.read).length;
      expect(unreadCount).toBeGreaterThanOrEqual(1);
      const marked = await seller.agent.post('/api/messages/read')
        .set('X-CSRF-Token', seller.csrfToken)
        .send({ product: productId, with: buyer.user.id });
      expect(marked.status).toBe(200);
      expect(marked.body.marked).toBe(unreadCount);
      const event = await readEvent;
      expect(String(event.product)).toBe(productId);
      expect(String(event.reader)).toBe(seller.user.id);
    } finally {
      buyerSocket.disconnect();
    }
  }, 15000);

  const messageAlerts = () => sentEmails.filter((email) => email.subject === 'New message on LocalKart');

  it('emails the offline receiver once per unread conversation', async () => {
    // The read-receipt test above left the seller with nothing unread,
    // and no socket is connected now, so the seller is offline.
    const marked = await seller.agent.post('/api/messages/read')
      .set('X-CSRF-Token', seller.csrfToken)
      .send({ product: productId, with: buyer.user.id });
    expect(marked.status).toBe(200);
    const before = messageAlerts().length;

    const first = await buyer.agent.post('/api/messages')
      .set('X-CSRF-Token', buyer.csrfToken)
      .send({ receiver: seller.user.id, product: productId, content: 'Email alert hello, is the book still there?' });
    expect(first.status).toBe(201);
    expect(messageAlerts().length).toBe(before + 1);
    const alert = messageAlerts()[messageAlerts().length - 1];
    expect(alert.to).toBe('rt-seller@localkart.test');
    expect(alert.text).toContain('Email alert hello');
    expect(alert.text).toContain(`/messages/${productId}/${buyer.user.id}`);

    // A second message while the first is still unread earns no second email.
    const second = await buyer.agent.post('/api/messages')
      .set('X-CSRF-Token', buyer.csrfToken)
      .send({ receiver: seller.user.id, product: productId, content: 'Second message, still unread' });
    expect(second.status).toBe(201);
    expect(messageAlerts().length).toBe(before + 1);
  }, 15000);

  it('does not email when the receiver is online', async () => {
    const marked = await seller.agent.post('/api/messages/read')
      .set('X-CSRF-Token', seller.csrfToken)
      .send({ product: productId, with: buyer.user.id });
    expect(marked.status).toBe(200);
    const before = messageAlerts().length;
    const sellerSocket = ioClient(socketUrl, {
      reconnection: false,
      extraHeaders: { Cookie: seller.cookie },
    });
    try {
      await waitFor(sellerSocket, 'connect');
      const sent = await buyer.agent.post('/api/messages')
        .set('X-CSRF-Token', buyer.csrfToken)
        .send({ receiver: seller.user.id, product: productId, content: 'Online, no email needed' });
      expect(sent.status).toBe(201);
      expect(messageAlerts().length).toBe(before);
    } finally {
      sellerSocket.disconnect();
    }
  }, 15000);

  it('still returns 201 when the email send fails', async () => {
    const marked = await seller.agent.post('/api/messages/read')
      .set('X-CSRF-Token', seller.csrfToken)
      .send({ product: productId, with: buyer.user.id });
    expect(marked.status).toBe(200);
    const failingFetch = async (url, options) => {
      if (String(url).includes('api.brevo.com')) throw new Error('Brevo is down');
      return realFetch(url, options);
    };
    global.fetch = failingFetch;
    try {
      const sent = await buyer.agent.post('/api/messages')
        .set('X-CSRF-Token', buyer.csrfToken)
        .send({ receiver: seller.user.id, product: productId, content: 'Brevo is down, message must still send' });
      expect(sent.status).toBe(201);
    } finally {
      global.fetch = captureBrevoCode;
    }
  }, 15000);
});
