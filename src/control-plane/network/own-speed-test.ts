import { HTTP_HEADERS, STREAMED_BODY } from "../../shared/constants.js";
import { SPEED_TEST_LIMITS, SPEED_TEST_URL } from "../../shared/network.js";

const BITS_PER_BYTE = 8;
const BITS_PER_MEGABIT = 1_000_000;

export interface MeasuredSpeed {
  downMbps: number;
  upMbps: number;
}

// Each worker repeats one transfer until time is up. The first moments are a connection getting up to speed, so
// they are not counted.
async function megabitsDuring(
  workers: number,
  milliseconds: number,
  transfer: (signal: AbortSignal, count: (bytes: number) => void) => Promise<void>,
) {
  const startedAt = Date.now();
  const stop = AbortSignal.timeout(milliseconds);
  let counted = 0;
  const count = (bytes: number) => {
    if (Date.now() - startedAt >= SPEED_TEST_LIMITS.warmUpMilliseconds) counted += bytes;
  };
  const worker = async () => {
    while (!stop.aborted) await transfer(stop, count);
  };
  const results = await Promise.allSettled(Array.from({ length: workers }, worker));
  const failure = results.find((result) => result.status === "rejected");
  // Every connection gave up before the time was over. What they had moved by then is no measurement of the line:
  // an upload is counted as it goes, so even one the server goes on to refuse has moved something.
  if (failure?.status === "rejected" && !stop.aborted) throw failure.reason;
  if (counted === 0) throw new Error("The speed test server sent nothing back.");
  const seconds = (milliseconds - SPEED_TEST_LIMITS.warmUpMilliseconds) / 1_000;
  return (counted * BITS_PER_BYTE) / BITS_PER_MEGABIT / seconds;
}

const refusedBy = (response: Response) => new Error(`The speed test server answered ${response.status}.`);

// No piece is cut before the connection asks for it.
const NOTHING_AHEAD = { highWaterMark: 0 } as const;

// An upload is handed over a piece at a time, each when the connection has taken the one before and asks for more,
// and counted then. A line too slow to get one upload through whole in the time still has what did get through
// counted, where it used to have nothing to show.
function inPieces(payload: Uint8Array, count: (bytes: number) => void) {
  let handedOver = 0;
  const pull = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const piece = payload.subarray(handedOver, handedOver + SPEED_TEST_LIMITS.uploadPieceBytes);
    if (piece.byteLength === 0) return controller.close();
    controller.enqueue(piece);
    handedOver += piece.byteLength;
    count(piece.byteLength);
  };
  return new ReadableStream<Uint8Array>({ pull }, NOTHING_AHEAD);
}

/**
 * The line as seen from this machine, for a router that will not run a test itself. Its own cable or Wi-Fi can hold
 * the figure down, so it says less about the provider than the router's own test does.
 */
export async function measureSpeed(
  baseUrl: string = SPEED_TEST_URL,
  milliseconds: number = SPEED_TEST_LIMITS.directionMilliseconds,
): Promise<MeasuredSpeed> {
  const downMbps = await megabitsDuring(SPEED_TEST_LIMITS.workers, milliseconds, async (signal, count) => {
    const response = await fetch(`${baseUrl}/__down?bytes=${SPEED_TEST_LIMITS.downloadBytes}`, { signal });
    if (!response.ok || response.body === null) throw refusedBy(response);
    for await (const chunk of response.body) count(chunk.byteLength);
  });
  const payload = new Uint8Array(SPEED_TEST_LIMITS.uploadBytes);
  // Said first, as it was when an upload went in a single piece: sent in pieces without it, an upload would reach
  // the server as one of unknown length.
  const headers = { [HTTP_HEADERS.contentLength]: String(payload.byteLength) };
  const upMbps = await megabitsDuring(SPEED_TEST_LIMITS.workers, milliseconds, async (signal, count) => {
    const body = inPieces(payload, count);
    const response = await fetch(`${baseUrl}/__up`, { method: "POST", headers, body, signal, ...STREAMED_BODY });
    await response.arrayBuffer();
    if (!response.ok) throw refusedBy(response);
  });
  return { downMbps, upMbps };
}
