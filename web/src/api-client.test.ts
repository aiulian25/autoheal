import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, ReadableError, api, queryRetryDelay, shouldRetryQuery } from "./api-client.js";
import { UNREADABLE_ANSWER_TEXT } from "./constants.js";

const refused = (status: number, body: Record<string, unknown> = {}) => new ApiError(status, "refused", body);

describe("asking again after a failed query", () => {
  it("waits as long as the server says after too many requests, a few times, and anything else once, at once", () => {
    const tooMany = refused(429, { retryAfterSeconds: 21 });
    expect([0, 1, 2, 3].map((failures) => shouldRetryQuery(failures, tooMany))).toEqual([true, true, true, false]);
    expect(queryRetryDelay(0, tooMany)).toBe(21_000);
    // Without the server's word, the rate limit's whole window.
    expect(queryRetryDelay(0, refused(429))).toBe(60_000);

    const broken = refused(500);
    expect([0, 1].map((failures) => shouldRetryQuery(failures, broken))).toEqual([true, false]);
    expect(queryRetryDelay(0, broken)).toBe(1_000);
    expect(shouldRetryQuery(1, new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("what an answer is taken for", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answering = (response: () => Response) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response()),
    );
  const html = (status: number) => () =>
    new Response("<html>proxy</html>", { status, headers: { "content-type": "text/html" } });

  it("is nothing for 204, and the JSON a success sends, a list or an object", async () => {
    answering(() => new Response(null, { status: 204 }));
    expect(await api("POST", "/api/x")).toBeUndefined();
    answering(() => Response.json([1, 2]));
    expect(await api("GET", "/api/x")).toEqual([1, 2]);
    answering(() => Response.json({ id: "a" }));
    expect(await api("POST", "/api/x")).toEqual({ id: "a" });
  });

  it("is no success from a page or an answer cut off, and a change is said to be unknown", async () => {
    answering(html(200));
    await expect(api("GET", "/api/x")).rejects.toEqual(new ReadableError(UNREADABLE_ANSWER_TEXT.read));
    await expect(api("POST", "/api/x")).rejects.toEqual(new ReadableError(UNREADABLE_ANSWER_TEXT.write));
    answering(() => new Response('{"id":', { status: 200 }));
    await expect(api("POST", "/api/x")).rejects.toBeInstanceOf(ReadableError);
  });

  it("stays a cancellation when the asking is called off as the answer comes", async () => {
    const asking = new AbortController();
    answering(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"id":'));
              asking.abort();
              controller.error(asking.signal.reason);
            },
          }),
        ),
    );
    await expect(api("GET", "/api/x", undefined, asking.signal)).rejects.toBe(asking.signal.reason);
  });

  it("is a refusal by its status when the refusal is no JSON", async () => {
    answering(html(503));
    await expect(api("GET", "/api/x")).rejects.toMatchObject({ status: 503, code: "503" });
    answering(html(429));
    const refusal = await api("GET", "/api/x").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ApiError);
    expect(shouldRetryQuery(0, refusal)).toBe(true);
  });
});
