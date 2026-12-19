import { createServer } from 'http';
import { createHmac } from 'crypto';
import { createSocketServer } from './socketServer';

const SECRET = 'test-relay-secret';

function passFor(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + 60 }),
  ).toString('base64url');
  const signature = createHmac('sha256', SECRET)
    .update(`mailvoidr.realtime.v1.${payload}`)
    .digest('base64url');
  return `${payload}.${signature}`;
}

/** Runs the real connection handler against a minimal in-memory socket. */
function connect(requirePass: boolean) {
  const io = createSocketServer(createServer(), { secret: SECRET, requirePass });
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const rooms = new Set<string>(['socket-1']);
  const socket = {
    id: 'socket-1',
    rooms,
    join: (room: string) => rooms.add(room),
    leave: (room: string) => rooms.delete(room),
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers[event] = handler;
    },
  };
  io.sockets.listeners('connection').forEach((listener) => (listener as (s: unknown) => void)(socket));
  return {
    join: (...args: unknown[]) => handlers['join-user-room'](...args),
    userRooms: () => [...rooms].filter((room) => room.startsWith('user-')),
  };
}

describe('join-user-room', () => {
  it('refuses a bare user ID or a bad pass when passes are required', () => {
    const client = connect(true);
    client.join('12');
    client.join('12', 'forged.pass');
    expect(client.userRooms()).toEqual([]);
  });

  it("joins the pass owner's room, whatever user ID is claimed", () => {
    const client = connect(true);
    client.join('99', passFor('12'));
    expect(client.userRooms()).toEqual(['user-12']);
  });

  it('still accepts a bare user ID while passes are optional', () => {
    const client = connect(false);
    client.join('12');
    expect(client.userRooms()).toEqual(['user-12']);
  });

  it('leaves the previous account when switching', () => {
    const client = connect(true);
    client.join('12', passFor('12'));
    client.join('13', passFor('13'));
    expect(client.userRooms()).toEqual(['user-13']);
  });
});
