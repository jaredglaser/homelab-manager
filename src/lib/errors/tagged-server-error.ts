import { createSerializationAdapter } from '@tanstack/react-router';

export type ServerFailureCode = 'invalid_input' | 'name_taken' | 'host_not_found' | 'host_not_pending' | 'change_not_saved' | 'stacks_repository_missing' | 'stacks_path_refused' | 'cancel_refused' | 'database_away';

/** A server refusal the browser words itself: its message is only the copy a direct caller reads. */
export class TaggedServerError extends Error {
  readonly code: ServerFailureCode;
  readonly field: string | null;

  constructor(code: ServerFailureCode, message: string, field: string | null = null) {
    super(message);
    this.name = 'TaggedServerError';
    this.code = code;
    this.field = field;
  }
}

/** Runs a removal's database work, so the browser can tell a change the database refused from any other failure. */
export async function tagUnsavedChange<T>(removed: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    console.error(`Removing ${removed} could not be saved to the database:`, err);
    throw new TaggedServerError('change_not_saved', 'The change could not be saved.');
  }
}

// Without this adapter, registered in src/start.ts, Start serializes a thrown Error as its message alone and the code never reaches the browser.
export const taggedServerErrorAdapter = createSerializationAdapter({
  key: 'hlm/tagged-server-error',
  test: (value): value is TaggedServerError => value instanceof TaggedServerError,
  toSerializable: (err) => ({ code: err.code, field: err.field, message: err.message }),
  fromSerializable: ({ code, field, message }) => new TaggedServerError(code, message, field),
});

export function isDatabaseAwayError(err: unknown): err is TaggedServerError {
  return err instanceof TaggedServerError && err.code === 'database_away';
}

/**
 * Retries a failed load three times, or until the database is back when that was the cause. A load the server refused
 * is not retried, because a refusal does not change on its own.
 */
export function retryUnlessRefused(failures: number, err: Error): boolean {
  if (isDatabaseAwayError(err)) return true;
  return !(err instanceof TaggedServerError) && failures < 3;
}
