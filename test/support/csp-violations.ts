/// <reference lib="dom" />
import type { BrowserContext, Page } from "playwright";

/**
 * Every document this context opens notes what its content security policy refuses. The browser's console says
 * nothing of an eval the page's own code tried and caught, so only this shows it.
 */
export async function recordCspViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { cspViolations: string[] }).cspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) =>
      violations.push(`${event.violatedDirective} ${event.blockedURI}`),
    );
  });
}

/** What the page's current document was refused since it loaded. */
export const cspViolations = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { cspViolations?: string[] }).cspViolations ?? []);
