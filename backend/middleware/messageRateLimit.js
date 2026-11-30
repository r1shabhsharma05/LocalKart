const { rateLimit } = require('express-rate-limit');

// Per-user, not per-IP: campus WiFi/NAT shares one public IP across many
// students, so an IP key would let one spammer block a whole hostel.
// protect runs before this middleware, so req.user is always set.
// The window/limit are env-overridable so tests can use a short window
// (MESSAGE_RATE_LIMIT_WINDOW_MS / MESSAGE_RATE_LIMIT_MAX); production
// defaults are 30 messages per minute per user.
const windowMs = Number(process.env.MESSAGE_RATE_LIMIT_WINDOW_MS) || 60 * 1000;
const limit = Number(process.env.MESSAGE_RATE_LIMIT_MAX) || 30;

const messageRateLimiter = rateLimit({
  windowMs,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user._id.toString(),
  message: { message: 'Too many messages, please wait a bit and try again.' },
});

module.exports = messageRateLimiter;
