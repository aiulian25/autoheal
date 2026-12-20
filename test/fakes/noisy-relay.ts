import { connect, createServer, type AddressInfo, type Socket } from "node:net";

const NOISE = Buffer.from("no record of an encrypted connection, where one is expected");
const LOOPBACK = "127.0.0.1";

/**
 * Stands between the two ends of an encrypted connection and adds noise right behind the far end's part of the
 * handshake. The near end has finished its handshake, and told whoever waited for it, when it comes to the noise.
 */
export async function startNoisyRelay(port: number) {
  const open = new Set<Socket>();
  const server = createServer((near) => {
    const far = connect(port, LOOPBACK);
    for (const socket of [near, far]) {
      open.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => open.delete(socket));
    }
    near.on("data", (data) => far.write(data));
    near.on("close", () => far.destroy());
    far.once("data", (data: Buffer) => {
      near.write(Buffer.concat([data, NOISE]));
      far.on("data", (more: Buffer) => near.write(more));
    });
    far.on("close", () => near.end());
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
