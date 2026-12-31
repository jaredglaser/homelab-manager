import { describe, it, expect, spyOn, beforeEach, afterEach } from 'bun:test';
import {
  COMPOSE_SAVE_FAILED_MESSAGE,
  DASHBOARD_UNREACHABLE_MESSAGE,
  HOST_NAME_TAKEN_MESSAGE,
  STACK_DELETE_FAILED_MESSAGE,
  STACK_NAME_TAKEN_MESSAGE,
  STACKS_ACTION_REFUSED_MESSAGE,
  STACKS_REPOSITORY_MISSING_MESSAGE,
  UNNAMED_VALUE_REJECTED_MESSAGE,
  isHostGone,
  isHostRemovalNoOp,
  removalFailureMessage,
  serverFailureCopy,
  stacksNameUnsupportedMessage,
  stacksPathTakenMessage,
  serverFnErrorMessage,
} from '../server-fn-error-copy';
import { TaggedServerError, taggedServerErrorAdapter } from '@/lib/errors/tagged-server-error';
import { defaultSerovalPlugins, makeSerovalPlugin } from '@tanstack/router-core/ssr/client';
import { fromCrossJSON, toCrossJSONAsync } from 'seroval';

const FALLBACK = 'Fallback copy for the caller.';
const wirePlugins = [makeSerovalPlugin(taggedServerErrorAdapter), ...defaultSerovalPlugins];

describe('serverFnErrorMessage', () => {
  let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

  beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('pins the copy for a delete that did not start', () => {
    expect(STACK_DELETE_FAILED_MESSAGE).toBe('The stack could not be deleted. Try again.');
  });

  it('pins the unreachable copy', () => {
    expect(DASHBOARD_UNREACHABLE_MESSAGE).toBe("Couldn't reach the dashboard. Check your connection and try again.");
  });

  it.each([
    ['Chrome', 'Failed to fetch'],
    ['Firefox', 'NetworkError when attempting to fetch resource.'],
    ['Safari', 'Load failed'],
  ])('maps the %s fetch failure to the unreachable copy', (_browser, text) => {
    expect(serverFnErrorMessage(new TypeError(text), FALLBACK)).toBe(DASHBOARD_UNREACHABLE_MESSAGE);
  });

  it.each([
    ['a permission denial', new Error('Insufficient permissions')],
    ['an expired session', new Error('Unauthorized')],
    ['a missing host', new Error('Host with id 12 not found')],
    ['an Error whose name claims TypeError', Object.assign(new Error('x'), { name: 'TypeError' })],
    ['a string', 'raw string'],
    ['undefined', undefined],
  ])('returns the fallback for %s', (_label, err) => {
    expect(serverFnErrorMessage(err, FALLBACK)).toBe(FALLBACK);
  });

  it('logs the original error exactly once', () => {
    const err = new Error('Host with id 12 not found');
    serverFnErrorMessage(err, FALLBACK);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]?.[0]).toBe(err);
  });
});

describe('serverFailureCopy', () => {
  const labels = { name: 'Host name' };
  let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

  beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('puts a rejected field under that field, named by the label the form shows it under', () => {
    const err = new TaggedServerError('invalid_input', 'The value for "name" was not accepted. Check it and try again.', 'name');
    expect(serverFailureCopy(err, { labels, fallback: FALLBACK })).toEqual({
      message: 'The value for "Host name" was not accepted. Check it and try again.',
      field: 'name',
    });
  });

  it.each([
    ['a field the form has no label for', 'capabilities.docker'],
    ['no field', null],
  ])('words a rejection of %s without naming one', (_label, field) => {
    const err = new TaggedServerError('invalid_input', 'server copy', field);
    expect(serverFailureCopy(err, { labels, fallback: FALLBACK })).toEqual({ message: UNNAMED_VALUE_REJECTED_MESSAGE, field: null });
    expect(UNNAMED_VALUE_REJECTED_MESSAGE).toBe('One of the values was not accepted. Check what you entered and try again.');
  });

  it('puts a taken name under the field the server tagged', () => {
    const err = new TaggedServerError('name_taken', 'A host named "dev-box" already exists. Choose another name.', 'name');
    expect(serverFailureCopy(err, { labels, taken: HOST_NAME_TAKEN_MESSAGE, fallback: FALLBACK })).toEqual({
      message: 'A host with this name already exists. Choose another name.',
      field: 'name',
    });
    expect(STACK_NAME_TAKEN_MESSAGE).toBe('A stack with this name already exists. Choose another name.');
  });

  it('never shows the server text of a taken name when the form has no copy for it', () => {
    const err = new TaggedServerError('name_taken', 'server copy', 'name');
    expect(serverFailureCopy(err, { labels, fallback: FALLBACK })).toEqual({ message: FALLBACK, field: null });
  });

  it('falls back like serverFnErrorMessage for an untagged error', () => {
    expect(serverFailureCopy(new Error('boom'), { labels, fallback: FALLBACK })).toEqual({ message: FALLBACK, field: null });
    expect(serverFailureCopy(new TypeError('Failed to fetch'), { labels, fallback: FALLBACK }).message).toBe(DASHBOARD_UNREACHABLE_MESSAGE);
  });

  it('names what is in the way when a stack cannot be written, instead of the fallback', () => {
    const refusal = new TaggedServerError('stacks_path_refused', stacksPathTakenMessage('plex', 'save'));
    expect(serverFailureCopy(refusal, { labels, fallback: FALLBACK })).toEqual({
      message: 'The stack can\'t be saved, because the stacks repository already has something else named "plex". Rename or remove it with git, then try again.',
      field: null,
    });
  });

  it.each([
    ['save', "The stack can't be saved, because "],
    ['settings', "The settings can't be saved, because "],
    ['delete', "The stack can't be deleted, because "],
    ['archive', "The copy can't be saved, because "],
  ] as const)('says what could not be done when a commit for %s is refused', (action, start) => {
    expect(stacksPathTakenMessage('plex', action)).toStartWith(start);
    expect(stacksNameUnsupportedMessage('plex', action)).toStartWith(start);
  });

  it('pins the words for a file name with a character that is not supported', () => {
    expect(stacksNameUnsupportedMessage('plex/caf\uFFFD.txt', 'save')).toBe(
      'The stack can\'t be saved, because the name "plex/caf\uFFFD.txt" in the stacks repository has a character that isn\'t supported. Rename it with git, then try again.',
    );
  });

  it('pins the compose save copy', () => {
    expect(COMPOSE_SAVE_FAILED_MESSAGE).toBe('The compose file could not be saved. Try again.');
  });
});

describe('missing stacks repository', () => {
  it('pins the words for an action and for a git client', () => {
    expect(STACKS_ACTION_REFUSED_MESSAGE).toBe(
      'The stacks repository is not in its folder, so nothing was changed. Check that its storage is mounted, restart the web container, then try again.',
    );
    expect(STACKS_REPOSITORY_MISSING_MESSAGE).toBe(
      'The stacks repository is not in its folder. Check that its storage is mounted, then restart the web container.',
    );
  });

  it('gives a form the action wording without a field', () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const refusal = new TaggedServerError('stacks_repository_missing', 'server wording');
    expect(serverFailureCopy(refusal, { labels: {}, fallback: FALLBACK })).toEqual({ message: STACKS_ACTION_REFUSED_MESSAGE, field: null });
    errorSpy.mockRestore();
  });
});

describe('host removal refusals', () => {
  it('blames the save only when the server says the change was not saved', () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    expect(removalFailureMessage(new TaggedServerError('change_not_saved', 'reworded'), 'ghost')).toBe(
      'ghost could not be removed, because the dashboard could not save the change. Check the server logs, then try again.',
    );
    const unexplained = 'ghost could not be removed. Reload the page, then try again. If it fails again, check the server logs.';
    expect(removalFailureMessage(new Error('Unauthorized'), 'ghost')).toBe(unexplained);
    expect(removalFailureMessage(new TaggedServerError('invalid_input', 'reworded', 'hostId'), 'ghost')).toBe(unexplained);
    expect(removalFailureMessage(new TypeError('Failed to fetch'), 'ghost')).toBe(DASHBOARD_UNREACHABLE_MESSAGE);
    errorSpy.mockRestore();
  });

  it('reads a gone host from the code, whatever the message says', () => {
    expect(isHostGone(new TaggedServerError('host_not_found', 'reworded'))).toBe(true);
    expect(isHostGone(new TaggedServerError('host_not_pending', 'reworded'))).toBe(false);
    expect(isHostGone(new Error('Host with id 1 not found'))).toBe(false);
  });

  it.each(['host_not_found', 'host_not_pending'] as const)('treats a %s refusal as a no-op discard', (code) => {
    expect(isHostRemovalNoOp(new TaggedServerError(code, 'reworded'))).toBe(true);
  });

  it('keeps every other failure out of the no-op discard', () => {
    expect(isHostRemovalNoOp(new TaggedServerError('invalid_input', 'server copy', 'hostId'))).toBe(false);
    expect(isHostRemovalNoOp(new Error('Host server1 is no longer pending'))).toBe(false);
    expect(isHostRemovalNoOp('boom')).toBe(false);
  });

  it.each(['host_not_found', 'host_not_pending'] as const)('keeps the %s code across the wire to the browser', async (code) => {
    const body = JSON.stringify(await toCrossJSONAsync({ error: new TaggedServerError(code, 'copy') }, { refs: new Map(), plugins: wirePlugins }));
    const received = (fromCrossJSON(JSON.parse(body), { refs: new Map(), plugins: wirePlugins }) as { error: unknown }).error;
    expect(received).toBeInstanceOf(TaggedServerError);
    expect(isHostRemovalNoOp(received)).toBe(true);
    expect(isHostGone(received)).toBe(code === 'host_not_found');
  });
});
