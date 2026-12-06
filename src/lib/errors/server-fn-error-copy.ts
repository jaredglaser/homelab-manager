import { TaggedServerError } from '@/lib/errors/tagged-server-error';

export const DASHBOARD_UNREACHABLE_MESSAGE = "Couldn't reach the dashboard. Check your connection and try again.";

export const HOST_NAME_TAKEN_MESSAGE = 'A host with this name already exists. Choose another name.';

export const STACK_NAME_TAKEN_MESSAGE = 'A stack with this name already exists. Choose another name.';

export const HOST_CREATE_FAILED_MESSAGE = 'The host could not be added. Try again.';

export const HOST_UPDATE_FAILED_MESSAGE = 'The host could not be updated. Try again.';

export const HOST_VERIFY_FAILED_MESSAGE = 'The connection to the agent could not be verified.';

export const STACK_CREATE_FAILED_MESSAGE = 'The stack could not be created. Try again.';

export const COMPOSE_SAVE_FAILED_MESSAGE = 'The compose file could not be saved. Try again.';

export const HOST_REMOVE_FAILED_MESSAGE = 'Failed to remove host';

export const HOST_GONE_MESSAGE = 'That host is no longer there to remove. Refresh to see the current state.';

export const UNNAMED_VALUE_REJECTED_MESSAGE = 'One of the values was not accepted. Check what you entered and try again.';

export function pendingHostDiscardFailedMessage(name: string): string {
  return `The pending host "${name}" could not be removed. Remove it from the host list.`;
}

export function stalePendingHostRemovalFailedMessage(name: string): string {
  return `The old pending host "${name}" could not be removed. Remove it from the host list.`;
}

export function valueRejectedMessage(label: string): string {
  return `The value for "${label}" was not accepted. Check it and try again.`;
}

/** User copy for a rejected server-function call. Never returns the error's own text. */
export function serverFnErrorMessage(err: unknown, fallback: string): string {
  console.error(err);
  // Server throws arrive as a plain Error, so a TypeError here means the request failed in the browser.
  return err instanceof TypeError ? DASHBOARD_UNREACHABLE_MESSAGE : fallback;
}

export function isHostRemovalNoOp(err: unknown): boolean {
  return err instanceof TaggedServerError && (err.code === 'host_not_found' || err.code === 'host_not_pending');
}

/** What the operator reads when a host removal fails. An unrecognized failure keeps the server's own text. */
export function hostRemovalFailureMessage(err: unknown): string {
  if (isHostRemovalNoOp(err)) return HOST_GONE_MESSAGE;
  return err instanceof Error ? err.message : HOST_REMOVE_FAILED_MESSAGE;
}

export interface ServerFailureCopyOptions {
  /** The label each field the form sends is shown under, keyed by the field's name on the wire. */
  labels: Readonly<Record<string, string>>;
  /** Copy for a name the server already holds. Without it a taken name reads as the fallback. */
  taken?: string;
  fallback: string;
}

export interface ServerFailureCopy {
  message: string;
  /** Set only when the message belongs under that field rather than at the top of the form. */
  field: string | null;
}

export function serverFailureCopy(err: unknown, { labels, taken, fallback }: ServerFailureCopyOptions): ServerFailureCopy {
  if (!(err instanceof TaggedServerError)) return { message: serverFnErrorMessage(err, fallback), field: null };
  console.error(err);
  if (err.code === 'name_taken' && taken) return { message: taken, field: err.field };
  if (err.code === 'invalid_input') {
    const label = err.field === null ? undefined : labels[err.field];
    return label ? { message: valueRejectedMessage(label), field: err.field } : { message: UNNAMED_VALUE_REJECTED_MESSAGE, field: null };
  }
  return { message: fallback, field: null };
}
