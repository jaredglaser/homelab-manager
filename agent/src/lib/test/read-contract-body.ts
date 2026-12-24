import { expect } from 'bun:test';
import type { z } from 'zod';

/** `parse` alone drops an extra field, so the raw body is compared too. */
export async function readContractBody<T>(response: Response, contract: z.ZodType<T>): Promise<T> {
  const body: unknown = await response.json();
  const parsed = contract.parse(body);
  expect(body).toEqual(parsed);
  return parsed;
}
