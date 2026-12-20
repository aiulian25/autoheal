import { createServer, type AddressInfo, type Socket } from "node:net";

const LOOPBACK = "127.0.0.1";

/** A machine that takes connections while the program behind them says nothing, as when that hangs or is paused. */
export class SilentServer {
  // Every connection it was ever asked for, and those not closed since.
  taken = 0;
  readonly open = new Set<Socket>();
  private readonly server = createServer((socket) => {
    this.taken += 1;
    this.open.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => this.open.delete(socket));
    // Read, or it would never hear that the other end closed.
    socket.resume();
  });

  static async start(): Promise<SilentServer> {
    const silent = new SilentServer();
    await new Promise<void>((resolve) => silent.server.listen(0, LOOPBACK, resolve));
    return silent;
  }

  url() {
    return `https://${LOOPBACK}:${(this.server.address() as AddressInfo).port}`;
  }

  async close() {
    for (const socket of this.open) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
