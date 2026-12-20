import type { HomeAssistantSettings } from "../../config/shared-settings.js";
import {
  HOME_ASSISTANT_COMMAND_TIMEOUT_MILLISECONDS,
  HOME_ASSISTANT_LIMITS,
  HOME_ASSISTANT_MESSAGE,
  HOME_ASSISTANT_MESSAGES,
  HOME_ASSISTANT_READ_COMMANDS,
  HOME_ASSISTANT_STATE_CHANGED,
  HOME_ASSISTANT_WEBSOCKET_PATH,
  HTTP_SCHEME_PATTERN,
  WEBSOCKET_SCHEME,
} from "../../shared/constants.js";
import type { z } from "zod";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { stateChangeSchema, type StateChange } from "./home-assistant-entries.js";

export type ReadCommand = (typeof HOME_ASSISTANT_READ_COMMANDS)[keyof typeof HOME_ASSISTANT_READ_COMMANDS];

/** The longest message read, and the most entries one list, or the states kept from it, may hold. */
export interface HomeAssistantLimits {
  messageCharacters: number;
  entries: number;
}

const READ_COMMANDS: ReadonlySet<string> = new Set(Object.values(HOME_ASSISTANT_READ_COMMANDS));

interface Message {
  id?: number;
  type: string;
  success?: boolean;
  result?: unknown;
  error?: { message?: string };
  event?: { data?: unknown };
  ha_version?: string;
}

interface Waiting {
  socket: WebSocket;
  type: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

// A frame that is not JSON (a proxy's error page) is skipped: thrown inside a socket listener, the
// error would end the whole process.
function parseMessage(data: unknown): Message | null {
  try {
    return JSON.parse(String(data)) as Message;
  } catch {
    return null;
  }
}

/** Home Assistant said no to the token: retrying would only add failed logins, which HA may ban. */
export class HomeAssistantTokenRefused extends Error {}

/**
 * Home Assistant's WebSocket API, read-only: it sends only the commands in
 * HOME_ASSISTANT_READ_COMMANDS and refuses anything else before it leaves. The token goes out once,
 * in the authentication message, and is never logged.
 */
export class HomeAssistantClient {
  private socket: WebSocket | null = null;
  private nextId = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly listeners = new Map<number, (data: unknown) => void>();
  // Ends the connection open now as a drop would, saying why; nothing while none is open.
  private endConnection: (reason: string) => void = () => {};

  constructor(
    private readonly settings: HomeAssistantSettings,
    readonly limits: HomeAssistantLimits = HOME_ASSISTANT_LIMITS,
  ) {}

  /** Opens and authenticates; resolves with HA's version. `onClosed` reports a later disconnect. */
  connect(onClosed: (reason: string) => void): Promise<string> {
    this.close();
    const socket = new WebSocket(
      `${this.settings.url.replace(HTTP_SCHEME_PATTERN, WEBSOCKET_SCHEME)}${HOME_ASSISTANT_WEBSOCKET_PATH}`,
    );
    this.socket = socket;
    return new Promise((resolve, reject) => {
      let authenticated = false;
      let ended = false;
      // Ends the connection once, however it ends: Node's WebSocket reports some failures (an
      // untrusted certificate) with "error" alone and never fires "close".
      const end = (reason: string) => {
        if (ended) {
          return;
        }
        ended = true;
        clearTimeout(deadline);
        this.failWaiting(socket, reason);
        // close() lets go of a socket before closing it, so this tells a drop from a deliberate close.
        const dropped = this.socket === socket;
        if (dropped) {
          this.socket = null;
        }
        socket.close();
        if (!authenticated) {
          reject(new Error(reason));
          return;
        }
        if (dropped) {
          onClosed(reason);
        }
      };
      const deadline = setTimeout(
        () => end(HOME_ASSISTANT_MESSAGES.timedOut(HOME_ASSISTANT_MESSAGE.auth)),
        HOME_ASSISTANT_COMMAND_TIMEOUT_MILLISECONDS,
      );
      this.endConnection = end;
      socket.addEventListener("message", (event) => {
        // Measured before it is read: reading it is what would fill memory. ponytail: Node's WebSocket hands a message
        // over only once all of it is in, up to its own 128 MiB; a lower bound on the wire needs a client that takes one.
        const tooBig = typeof event.data === "string" && event.data.length > this.limits.messageCharacters;
        if (tooBig) {
          end(HOME_ASSISTANT_MESSAGES.tooBig(this.limits.messageCharacters));
          return;
        }
        const message = parseMessage(event.data);
        if (message === null) {
          return;
        }
        if (message.type === HOME_ASSISTANT_MESSAGE.authRequired) {
          socket.send(JSON.stringify({ type: HOME_ASSISTANT_MESSAGE.auth, access_token: this.settings.token }));
          return;
        }
        if (message.type === HOME_ASSISTANT_MESSAGE.authInvalid) {
          reject(new HomeAssistantTokenRefused(HOME_ASSISTANT_MESSAGES.tokenRefused));
          end(HOME_ASSISTANT_MESSAGES.tokenRefused);
          return;
        }
        if (message.type === HOME_ASSISTANT_MESSAGE.authOk) {
          authenticated = true;
          clearTimeout(deadline);
          resolve(message.ha_version ?? "");
          return;
        }
        this.dispatch(message);
      });
      socket.addEventListener("close", (event) => end(event.reason || HOME_ASSISTANT_MESSAGES.closed(event.code)));
      socket.addEventListener("error", () => end(HOME_ASSISTANT_MESSAGES.connectionFailed));
    });
  }

  /** What Home Assistant answers a read with, as it sent it: nothing here says what that holds. */
  command(type: ReadCommand): Promise<unknown> {
    return this.send(type, {}).answered;
  }

  /**
   * What Home Assistant lists, each entry as `entry` reads one. One that is not one is left out and the rest are
   * still read; an answer that is no list is refused whole, so whoever asked keeps what it last read.
   */
  async list<Entry>(type: ReadCommand, entry: z.ZodType<Entry>): Promise<Entry[]> {
    const answer = await this.command(type);
    if (!Array.isArray(answer)) {
      throw new Error(HOME_ASSISTANT_MESSAGES.notAList(type));
    }
    // A list past this is no home's: none of it is kept, and the connection ends.
    if (answer.length > this.limits.entries) {
      const reason = HOME_ASSISTANT_MESSAGES.tooMany(type, this.limits.entries);
      this.breakOff(reason);
      throw new Error(reason);
    }
    return answer.flatMap((sent: unknown) => {
      const read = entry.safeParse(sent);
      return read.success ? [read.data] : [];
    });
  }

  /** Every state change from now on goes to `listener`; resolves once Home Assistant confirmed it. */
  subscribeStateChanges(listener: (change: StateChange) => void): Promise<void> {
    // A change that is not one (no data, or no state where there should be) is left out, not taken in half.
    return this.subscribe(HOME_ASSISTANT_STATE_CHANGED, (data) => {
      const change = stateChangeSchema.safeParse(data);
      if (change.success) listener(change.data);
    });
  }

  /** Each event of this type from now on goes to `listener`; resolves once Home Assistant confirmed it. */
  async subscribe(eventType: string, listener: (data: unknown) => void): Promise<void> {
    const { id, answered } = this.send(HOME_ASSISTANT_READ_COMMANDS.subscribe, { event_type: eventType });
    this.listeners.set(id, listener);
    await answered;
  }

  /**
   * Ends the connection as if Home Assistant had dropped it, for what it sent past the limits: what was asked fails
   * with this reason, and whoever follows the connection hears it was lost, and why.
   */
  breakOff(reason: string) {
    this.endConnection(reason);
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.listeners.clear();
    socket?.close();
  }

  private send(type: string, fields: Record<string, unknown>): { id: number; answered: Promise<unknown> } {
    const id = this.nextId++;
    // Checked here as well as by the type: the guarantee must hold whoever calls this.
    if (!READ_COMMANDS.has(type)) {
      return { id, answered: Promise.reject(new Error(HOME_ASSISTANT_MESSAGES.readOnly(type))) };
    }
    const socket = this.socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      return { id, answered: Promise.reject(new Error(HOME_ASSISTANT_MESSAGES.notConnected)) };
    }
    const answered = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(HOME_ASSISTANT_MESSAGES.timedOut(type)));
      }, HOME_ASSISTANT_COMMAND_TIMEOUT_MILLISECONDS);
      this.waiting.set(id, { socket, type, resolve, reject, timer });
    });
    // id and type last, so no field can stand in for them.
    socket.send(JSON.stringify({ ...fields, id, type }));
    return { id, answered };
  }

  private dispatch(message: Message) {
    if (message.id === undefined) {
      return;
    }
    if (message.type === HOME_ASSISTANT_MESSAGE.event) {
      // What a listener does never reaches the socket: thrown there, it would end the whole process.
      try {
        this.listeners.get(message.id)?.(message.event?.data);
      } catch (error) {
        log(HOME_ASSISTANT_MESSAGES.eventNotHandled(describeError(error)));
      }
      return;
    }
    const waiting = this.waiting.get(message.id);
    if (message.type !== HOME_ASSISTANT_MESSAGE.result || waiting === undefined) {
      return;
    }
    this.waiting.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.success) {
      waiting.resolve(message.result);
      return;
    }
    waiting.reject(new Error(HOME_ASSISTANT_MESSAGES.commandFailed(waiting.type, message.error?.message ?? "")));
  }

  private failWaiting(socket: WebSocket, reason: string) {
    for (const [id, waiting] of this.waiting) {
      if (waiting.socket !== socket) {
        continue;
      }
      clearTimeout(waiting.timer);
      waiting.reject(new Error(reason));
      this.waiting.delete(id);
    }
  }
}
