// One shared Socket.io connection for chat. The session cookie is HttpOnly,
// so the browser sends it with the handshake automatically (withCredentials);
// the server rejects the handshake without a valid session, same as REST.
// socket.io-client reconnects on its own after a drop.
import { io } from 'socket.io-client';
import { API_ORIGIN } from './axios';

let socket = null;

export function getSocket() {
  if (socket) return socket;
  socket = io(API_ORIGIN, {
    withCredentials: true,
    transports: ['websocket', 'polling'],
  });
  return socket;
}
