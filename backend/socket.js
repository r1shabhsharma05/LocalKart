// Socket.io real-time layer for chat. REST stays the source of truth:
// POST /api/messages creates the message; this module only pushes the
// already-created message to the receiver's (and sender's) room.
// Auth mirrors the REST `protect` middleware: same signed JWT cookie,
// same authVersion check — a socket without a valid session gets nothing.
//
// NOTE: the server instance is stored on the Express app
// (app.set('socketIo', ...)), NOT in a module-level variable — Vitest
// loads CJS modules twice (import vs require get separate instances),
// so a module singleton silently no-ops from the controller. The app
// object is the one thing controller and server truly share.
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const User = require('./models/User');
const { getCookie, SESSION_COOKIE } = require('./utils/cookies');

const allowedSocketOrigins = () => {
  const origins = new Set(
    (process.env.FRONTEND_URL || '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
      .map((origin) => {
        try {
          return new URL(origin).origin;
        } catch {
          return origin;
        }
      }),
  );
  if (process.env.NODE_ENV !== 'production') {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
    origins.add('http://localhost:5174');
    origins.add('http://127.0.0.1:5174');
  }
  return origins;
};

const createSocketServer = (httpServer) => {
  const allowedOrigins = allowedSocketOrigins();
  const socketServer = new Server(httpServer, {
    cors: {
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
    },
  });

  socketServer.use(async (socket, next) => {
    const token = getCookie(socket.handshake, SESSION_COOKIE);
    if (!token) return next(new Error('unauthorized'));

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return next(new Error('unauthorized'));
    }

    const user = await User.findById(decoded.id).select('+authVersion -password');
    if (!user || Number(decoded.authVersion || 0) !== Number(user.authVersion || 0)) {
      return next(new Error('unauthorized'));
    }
    socket.user = user;
    return next();
  });

  socketServer.on('connection', (socket) => {
    socket.join(`user:${socket.user._id}`);
  });

  return socketServer;
};

module.exports = { createSocketServer };
