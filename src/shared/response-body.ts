import { HTTP_HEADERS } from "./constants.js";

/**
 * A response's body as text, refused past `limit` bytes whatever the server declares, and read no further: a server
 * that is not trusted can keep sending, and holding all of it is what would fill memory.
 */
export async function textWithin(response: Response, limit: number, tooLarge: () => Error): Promise<string> {
  if (Number(response.headers.get(HTTP_HEADERS.contentLength)) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) {
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}
