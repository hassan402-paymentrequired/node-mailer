import type { Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { serverEnv } from './config/serverEnv';
import logger from './utils/logger';
import { verifyRealtimePass } from './utils/realtimePass';

export interface SocketAuthOptions {
  secret: string;
  requirePass: boolean;
}

export function createSocketServer(
  httpServer: HttpServer,
  auth: SocketAuthOptions = {
    secret: serverEnv.internalRelaySecret,
    requirePass: serverEnv.realtimeRequirePass,
  },
): SocketIOServer {
  if (auth.requirePass && !auth.secret) {
    logger.error('REALTIME_REQUIRE_PASS is on but INTERNAL_RELAY_SECRET is not set: all live updates will be refused');
  }

  const allowedOrigins = (process.env.WS_CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const io = new SocketIOServer(httpServer, {
    cors: {
      origin:
        allowedOrigins.length > 0
          ? allowedOrigins
          : (origin, callback) => {
              callback(null, origin ?? true);
            },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    transports: ['polling', 'websocket'],
    allowEIO3: true,
  });

  io.on('connection', (socket) => {
    logger.info('Client connected to WebSocket', { socketId: socket.id });

    socket.on('join-user-room', (claimedUserId: unknown, pass?: unknown) => {
      const verifiedUserId = verifyRealtimePass(pass, auth.secret);

      if (!verifiedUserId) {
        const details = { socketId: socket.id, claimedUserId, passSent: Boolean(pass) };

        if (auth.requirePass) {
          logger.warn('Live updates refused: no valid pass', details);
          return;
        }

        logger.warn('Live updates joined without a valid pass', details);
      }

      const userId = verifiedUserId ?? String(claimedUserId);
      const roomName = `user-${userId}`;

      // One account per connection, so switching accounts stops the previous one's alerts.
      socket.rooms.forEach((room) => {
        if (room.startsWith('user-') && room !== roomName) {
          socket.leave(room);
        }
      });

      socket.join(roomName);
      logger.info('User joined room', { socketId: socket.id, userId, roomName, verified: Boolean(verifiedUserId) });
    });

    socket.on('disconnect', () => {
      logger.info('Client disconnected from WebSocket', { socketId: socket.id });
    });
  });

  return io;
}
