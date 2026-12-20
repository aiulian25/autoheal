import { describe, expect, it } from "vitest";
import { textWithin } from "./response-body.js";

describe("a response's body, within a limit", () => {
  const tooLarge = () => new Error("too large");

  it("reads a body as long as its limit", async () => {
    expect(await textWithin(new Response("twelve bytes"), 12, tooLarge)).toBe("twelve bytes");
  });

  it("refuses a body a byte longer than its limit", async () => {
    await expect(textWithin(new Response("thirteen byte"), 12, tooLarge)).rejects.toThrow("too large");
  });

  it("refuses a body that says it is longer than its limit, before reading any of it", async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          reads += 1;
          controller.enqueue(new Uint8Array(1));
        },
      },
      { highWaterMark: 0 },
    );
    const declared = new Response(body, { headers: { "content-length": "1000" } });

    await expect(textWithin(declared, 12, tooLarge)).rejects.toThrow("too large");
    expect(reads).toBe(0);
  });
});
