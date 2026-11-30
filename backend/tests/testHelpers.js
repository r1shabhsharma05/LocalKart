// Shared setup for backend API tests — env, Brevo stub, in-memory Mongo,
// one-agent-per-user + register/verify helpers. Written once here and
// imported by api.test.js and messageRateLimit.test.js: copy-pasting this
// setup across test files trips Sonar's duplication gate (26.6% on new
// code when the rate-limit file duplicated it).
import { mkdtemp, rm } from 'node:fs/promises';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

export function setupTestEnv(extraEnv = {}) {
  process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-bytes-long!';
  process.env.BREVO_API_KEY = 'test-brevo-key';
  process.env.BREVO_FROM = 'test@localkart.test';
  process.env.NODE_ENV = 'test';
  // Live parity: Render sets CAMPUS_NAME=GLA, so listings store college
  // "GLA" while signup accepts "GLA University". Messaging must accept both.
  process.env.CAMPUS_NAME = 'GLA';
  Object.assign(process.env, extraEnv);
}

// Stubs the Brevo HTTP call so the OTP code the controller generates can
// be read back from the request it would have sent. Only OTP mail carries
// a code: a chat-alert body holds ObjectIds and user text, which could
// contain a stray 6-digit run that would poison the code.
export function createBrevoStub(sentCodes, sentEmails, realFetch) {
  return async (url, options) => {
    if (String(url).includes('api.brevo.com')) {
      const body = JSON.parse(options.body);
      if (sentEmails) sentEmails.push({ to: body.to?.[0]?.email, subject: body.subject, text: body.textContent });
      if (/verification code|password/i.test(body.subject || '')) {
        const match = /(\d{6})/.exec(body.textContent || '');
        if (match) sentCodes.push(match[1]);
      }
      return { ok: true, status: 201, text: async () => '{}', json: async () => ({}) };
    }
    return realFetch(url, options);
  };
}

// Explicit dbPath so afterAll can remove it even if create() throws:
// the default /tmp path leaked ~200MB per failed run and filled this
// VM's 512MB /tmp until mongod itself failed with fassert().
export async function startTestDb() {
  const mongoDbPath = await mkdtemp(path.join(os.tmpdir(), 'localkart-mongo-'));
  const mongo = await MongoMemoryServer.create({ instance: { dbPath: mongoDbPath } });
  process.env.MONGO_URI = mongo.getUri();
  await mongoose.connect(process.env.MONGO_URI);
  return { mongo, mongoDbPath };
}

export async function stopTestDb(mongo, mongoDbPath) {
  if (mongo) {
    await mongoose.disconnect().catch(() => {});
    await mongo.stop().catch(() => {});
  }
  if (mongoDbPath) await rm(mongoDbPath, { recursive: true, force: true }).catch(() => {});
}

// One agent per user: cookies (session + CSRF) persist across its requests.
export const agentFor = async (app) => {
  const agent = request.agent(app);
  const csrf = await agent.get('/api/auth/csrf-token');
  return { agent, csrfToken: csrf.body.token };
};

export const registerAndVerify = async (agent, csrfToken, email, sentCodes, name = 'Test User') => {
  const res = await agent.post('/api/auth/register')
    .set('X-CSRF-Token', csrfToken)
    .send({ name, email, password: 'Password@123', college: 'GLA University' });
  if (res.status !== 200) throw new Error(`register failed for ${email}: ${res.status}`);
  const code = sentCodes[sentCodes.length - 1];
  if (!/^\d{6}$/.test(code || '')) throw new Error(`no OTP code captured for ${email}`);
  const verified = await agent.post('/api/auth/verify-email')
    .set('X-CSRF-Token', csrfToken)
    .send({ email, code });
  if (verified.status !== 201) throw new Error(`verify failed for ${email}: ${verified.status}`);
  return verified.body.user;
};
