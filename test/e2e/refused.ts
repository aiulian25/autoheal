import type { APIResponse, BrowserContext } from "@playwright/test";
import { API_PREFIX, HTTP_STATUS } from "../../src/shared/constants.js";

// The dashboard refuses a caller past its limit until that minute is over, and the suite asks far faster than a
// person: with package jobs running back to back, its one open page alone goes past the limit.
export const REFUSAL_PATIENCE_MILLISECONDS = 75_000;
const ASK_AGAIN_MILLISECONDS = 2_000;

/**
 * What the dashboard answers once it takes `ask`: one refused for coming too fast is asked again, as a person who
 * waited would.
 */
export async function askedAgain(ask: () => Promise<APIResponse>): Promise<APIResponse> {
  const deadline = Date.now() + REFUSAL_PATIENCE_MILLISECONDS;
  for (;;) {
    const response = await ask();
    if (response.status() !== HTTP_STATUS.tooManyRequests || Date.now() >= deadline) return response;
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MILLISECONDS));
  }
}

/**
 * Every change a page of this context asks for, asked again the same way. A read is left alone: the page asks those
 * again itself, and some never end.
 */
export const askChangesAgain = (context: BrowserContext) =>
  context.route(`**${API_PREFIX}**`, async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    await route.fulfill({ response: await askedAgain(() => route.fetch()) });
  });
