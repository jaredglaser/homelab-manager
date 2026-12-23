import { test as base, expect, type Locator, type Page } from '@playwright/test';

import { registeredServerFnNames } from '@/lib/mock/handlers/server-functions';

/**
 * Override the result of a server function for a test, layered on top of the
 * shared MSW mocks. The function name is the `createServerFn` export (e.g.
 * `listStacks`); `result` replaces what the mock would return (an empty list, an
 * alternate session, ...).
 *
 * This is the "modify requests" half of the harness. It cannot use `page.route`:
 * MSW's service worker answers `/_serverFn` before the request reaches
 * Playwright's network layer. Instead it seeds `window.__mockServerFnOverrides`,
 * which the MSW handler (running in the page) reads. Must be called before
 * `page.goto` so the override is present for the first call (e.g. the session
 * check on load).
 */
export async function overrideServerFn(
  page: Page,
  functionName: string,
  result: unknown,
): Promise<void> {
  if (!registeredServerFnNames.includes(functionName)) {
    throw new Error(
      `overrideServerFn: "${functionName}" is not a mocked server function. Known names: ${registeredServerFnNames.join(', ')}`,
    );
  }
  await page.addInitScript(
    ([name, value]) => {
      const w = window as typeof window & {
        __mockServerFnOverrides?: Record<string, unknown>;
      };
      w.__mockServerFnOverrides = w.__mockServerFnOverrides ?? {};
      w.__mockServerFnOverrides[name as string] = value;
    },
    [functionName, result] as const,
  );
}

/**
 * The failing counterpart of `overrideServerFn`: the call rejects with a tagged refusal, serialized the way the real
 * server sends it. Must be called before `page.goto`.
 */
export async function rejectServerFn(
  page: Page,
  functionName: string,
  rejection: { code: 'invalid_input' | 'name_taken'; field: string | null; message: string },
): Promise<void> {
  if (!registeredServerFnNames.includes(functionName)) {
    throw new Error(`rejectServerFn: "${functionName}" is not a mocked server function.`);
  }
  await page.addInitScript(
    ([name, value]) => {
      const w = window as typeof window & {
        __mockServerFnRejections?: Record<string, unknown>;
      };
      w.__mockServerFnRejections = w.__mockServerFnRejections ?? {};
      w.__mockServerFnRejections[name] = value;
    },
    [functionName, rejection] as const,
  );
}

/** Keeps every later call of a server function in flight until the returned function answers it, or fails it with that message under `reject`. Call it after `page.goto`, because a promise cannot be passed into the page. */
export async function stallServerFn(page: Page, functionName: string, { reject: fails = false } = {}): Promise<(result: unknown) => Promise<void>> {
  if (!registeredServerFnNames.includes(functionName)) {
    throw new Error(`stallServerFn: "${functionName}" is not a mocked server function.`);
  }
  const answer = await page.evaluateHandle(([name, rejects]) => {
    const w = window as typeof window & { __mockServerFnOverrides?: Record<string, unknown> };
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    w.__mockServerFnOverrides = { ...w.__mockServerFnOverrides, [name]: promise };
    return rejects ? (message: unknown) => reject(new Error(String(message))) : resolve;
  }, [functionName, fails] as const);
  return (result) => answer.evaluate((resolve, value) => { resolve(value); }, result);
}

/**
 * A single change is also produced by the page settling after load, so two are
 * required: only the second one rules out a stream that sent one frame and died.
 * `target` must be the narrowest locator carrying streamed values, since a
 * page-wide one is satisfied by unrelated chrome.
 */
export async function expectLiveTextUpdate(
  target: Locator,
  timeoutMs = 8000,
): Promise<void> {
  let previous = await target.innerText();
  for (let change = 0; change < 2; change++) {
    await expect
      .poll(async () => (await target.innerText()) !== previous, { timeout: timeoutMs })
      .toBe(true);
    previous = await target.innerText();
  }
}

export const test = base;
export { expect };
