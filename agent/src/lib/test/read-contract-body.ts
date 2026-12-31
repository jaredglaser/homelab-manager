import { expect } from 'bun:test';
import type { z } from 'zod';

/** `parse` silently drops a field the contract does not list. Comparing with the raw body catches it. */
export async function readContractBody<T>(response: Response, contract: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  const parsed = contract.parse(body);
  expect(body).toEqual(parsed);
  return parsed;
}
