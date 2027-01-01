import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { LISTENER_CLOSE_GRACE_MILLISECONDS } from "../../shared/constants.js";

export interface TlsMaterial {
  cert: Buffer;
  key: Buffer;
}

export interface ServerOptions {
  // Null in tests, which talk to the server through inject().
  tls: TlsMaterial | null;
  // Which senders may say, in X-Forwarded-*, whom a request is for; asked for every request. Null for none.
  isTrustedProxy: ((address: string) => boolean) | null;
  bodyLimit: number;
}

export function createServer({ tls, isTrustedProxy, bodyLimit }: ServerOptions): FastifyInstance {
  const options = {
    logger: false,
    trustProxy: isTrustedProxy ?? false,
    genReqId: () => randomUUID(),
    bodyLimit,
    // An idle connection is closed at once, as a browser's spare one or the one Node 24's keep-alive agent pools when a
    // request is aborted while connecting: close() would otherwise wait for it. One with a reply on its way is left to
    // finish, within closeWithin's bound.
    forceCloseConnections: "idle" as const,
  };
  // One cast: Fastify types an HTTPS instance differently, the routes do not care which it is.
  const app = (tls === null ? Fastify(options) : Fastify({ ...options, https: tls })) as unknown as FastifyInstance;
  return withConnectionsKept(app);
}

const connectionsOf = new WeakMap<FastifyInstance, Set<Socket>>();

// A connection by its two ends, the same for the raw socket a listener accepts and the TLS one a request comes over.
const endsOf = (socket: Socket) => `${socket.remoteAddress}:${socket.remotePort}`;

/**
 * Keeps every connection the listener accepts, from the moment it is accepted, and how many replies each has on their
 * way. As the listener closes, every one with none is closed at once: a TLS one that never finished its handshake is
 * no HTTP connection yet, and one that never sent a request is not idle to Node, so nothing else would close either.
 */
export function withConnectionsKept(app: FastifyInstance): FastifyInstance {
  const sockets = new Set<Socket>();
  const replying = new Map<string, number>();
  connectionsOf.set(app, sockets);
  app.server.on("connection", (socket: Socket) => {
    const ends = endsOf(socket);
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      replying.delete(ends);
    });
  });
  app.server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const ends = endsOf(request.socket as Socket);
    replying.set(ends, (replying.get(ends) ?? 0) + 1);
    response.once("close", () => replying.set(ends, Math.max(0, (replying.get(ends) ?? 1) - 1)));
  });
  app.addHook("preClose", (done) => {
    for (const socket of sockets) {
      if ((replying.get(endsOf(socket)) ?? 0) === 0) socket.destroy();
    }
    done();
  });
  return app;
}

/**
 * Stops a listener in a bounded time: it takes no new connection, idle ones close at once, a reply on its way may
 * finish within `graceMilliseconds`, and whatever is still open then (a handshake never finished, a stream never
 * ending, a reply too slow) is cut. The caller's own deadline is never what ends it.
 */
export async function closeWithin(app: FastifyInstance, graceMilliseconds = LISTENER_CLOSE_GRACE_MILLISECONDS) {
  const sockets = connectionsOf.get(app) ?? new Set<Socket>();
  const cut = setTimeout(() => {
    for (const socket of sockets) socket.destroy();
  }, graceMilliseconds);
  try {
    await app.close();
  } finally {
    clearTimeout(cut);
  }
}
