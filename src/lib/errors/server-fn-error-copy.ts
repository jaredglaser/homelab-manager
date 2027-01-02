import { TaggedServerError } from '@/lib/errors/tagged-server-error';

export const DASHBOARD_UNREACHABLE_MESSAGE = "Couldn't reach the dashboard. Check your connection and try again.";

export const HOST_NAME_TAKEN_MESSAGE = 'A host with this name already exists. Choose another name.';

export const STACK_NAME_TAKEN_MESSAGE = 'A stack with this name already exists. Choose another name.';

export const HOST_CREATE_FAILED_MESSAGE = 'The host could not be added. Try again.';

export const HOST_UPDATE_FAILED_MESSAGE = 'The host could not be updated. Try again.';

export const STACK_CREATE_FAILED_MESSAGE = 'The stack could not be created. Try again.';

export const STACK_DELETE_FAILED_MESSAGE = 'The stack could not be deleted. Try again.';

export const COMPOSE_SAVE_FAILED_MESSAGE = 'The compose file could not be saved. Try again.';

export const STACKS_ACTION_REFUSED_MESSAGE =
  'The stacks repository is not in its folder, so nothing was changed. Check that its storage is mounted, restart the web container, then try again.';

export const STACKS_REPOSITORY_MISSING_MESSAGE =
  'The stacks repository is not in its folder. Check that its storage is mounted, then restart the web container.';

export const STACKS_DATABASE_AWAY_MESSAGE = 'Could not load the stacks because the database does not answer. Trying again.';

export const UNNAMED_VALUE_REJECTED_MESSAGE = 'One of the values was not accepted. Check what you entered and try again.';

const REFUSED_COMMIT = {
  save: "The stack can't be saved",
  settings: "The settings can't be saved",
  delete: "The stack can't be deleted",
  archive: "The copy can't be saved",
  rollback: "The stack can't be rolled back",
};

export type CommitAction = keyof typeof REFUSED_COMMIT;

export function stacksPathTakenMessage(path: string, action: CommitAction): string {
  return `${REFUSED_COMMIT[action]}, because the stacks repository already has something else named "${path}". Rename or remove it with git, then try again.`;
}

export function stacksNameUnsupportedMessage(path: string, action: CommitAction): string {
  return `${REFUSED_COMMIT[action]}, because the name "${path}" in the stacks repository has a character that isn't supported. Rename it with git, then try again.`;
}

/** Shown after "Rollback of <host>/<stack> failed: ". */
export const ROLLBACK_NOT_SAVED_MESSAGE =
  'The change could not be saved in the stacks repository, so nothing was deployed. Check the server logs, then try again.';

export function adoptWouldReplaceMessage(stack: string, host: string): string {
  return `The repository already has a stack named ${stack}, on ${host}. Adopting this one would replace its file. Nothing was changed.`;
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

/** User copy for a failed removal of a host, ZFS node or Proxmox cluster, shown in its Remove dialog. */
export function removalFailureMessage(err: unknown, name: string): string {
  return serverFnErrorMessage(
    err,
    err instanceof TaggedServerError && err.code === 'change_not_saved'
      ? `${name} could not be removed, because the dashboard could not save the change. Check the server logs, then try again.`
      : `${name} could not be removed. Reload the page, then try again. If it fails again, check the server logs.`,
  );
}

export function isHostGone(err: unknown): boolean {
  return err instanceof TaggedServerError && err.code === 'host_not_found';
}

export function isHostRemovalNoOp(err: unknown): boolean {
  return isHostGone(err) || (err instanceof TaggedServerError && err.code === 'host_not_pending');
}

export function isStacksRepositoryMissing(err: unknown): err is TaggedServerError {
  return err instanceof TaggedServerError && err.code === 'stacks_repository_missing';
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
  if (err.code === 'stacks_repository_missing') return { message: STACKS_ACTION_REFUSED_MESSAGE, field: null };
  // The server's own text is safe to show here: stacksPathTakenMessage or stacksNameUnsupportedMessage wrote it for the user.
  if (err.code === 'stacks_path_refused') return { message: err.message, field: null };
  if (err.code === 'name_taken' && taken) return { message: taken, field: err.field };
  if (err.code === 'invalid_input') {
    const label = err.field === null ? undefined : labels[err.field];
    return label ? { message: valueRejectedMessage(label), field: err.field } : { message: UNNAMED_VALUE_REJECTED_MESSAGE, field: null };
  }
  return { message: fallback, field: null };
}
