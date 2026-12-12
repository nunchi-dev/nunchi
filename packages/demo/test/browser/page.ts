import { expect, type Page } from '@playwright/test';

// What the tests read from the page.

export const sent = (page: Page) => page.locator('.sent-status');
export const status = (page: Page) => page.locator('.status-line');

/** The reading of the browser is over, and the server confirmed it. */
export async function read(page: Page) {
  await expect(sent(page)).toHaveText(/^The server confirmed that it got/, { timeout: 60_000 });
}

export interface Payload {
  readonly sid: string;
  readonly mode: string;
  readonly consentLevel: string;
  readonly signals: readonly {
    readonly id: string;
    readonly ctx: string;
    readonly ok: boolean;
    readonly raw?: unknown;
    readonly blobRefs?: readonly string[];
  }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

/** The texts of everything that the page says it sent. */
export async function sentTexts(page: Page): Promise<Record<string, unknown>[]> {
  for (const details of await page.locator('#sent details').all()) {
    await details.evaluate((element: HTMLDetailsElement) => {
      element.open = true;
    });
    // The page lays a text out when it is opened.
    await expect(details.locator('pre')).not.toBeEmpty();
  }
  const texts = await page.locator('#sent pre').allTextContents();
  return texts.map((text) => JSON.parse(text));
}

/** The payload that the page says it sent. */
export async function payloadOf(page: Page): Promise<Payload> {
  const payloads = (await sentTexts(page)).filter((json) => 'payloadId' in json);
  return payloads.at(-1) as unknown as Payload;
}
