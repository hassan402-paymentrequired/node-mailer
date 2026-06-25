import type { Server as HttpServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import logger from './utils/logger';

export function createSocketServer(httpServer: HttpServer): SocketIOServer {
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

    socket.on('join-user-room', (userId: string) => {
      const roomName = `user-${userId}`;
      socket.join(roomName);
      logger.info('User joined room', { socketId: socket.id, userId, roomName });
    });

    socket.on('disconnect', () => {
      logger.info('Client disconnected from WebSocket', { socketId: socket.id });
    });
  });

  return io;
}
