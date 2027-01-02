import { afterEach, expect, mock, test } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import StacksLoadFailure from '../StacksLoadFailure';

const missing = new TaggedServerError('stacks_repository_missing', 'server wording');

afterEach(cleanup);

test('says what is wrong, links the guide and checks again on request', async () => {
  const onCheckAgain = mock(() => {});
  const { container, rerender } = render(<StacksLoadFailure error={missing} isChecking={false} onCheckAgain={onCheckAgain} />);

  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'The stacks repository is not in its folder. Check that its storage is mounted, restart the web container, then press Check again. If you removed, replaced or restored the repository, follow "Start over" in the guide.',
  );
  expect(screen.getByRole('link', { name: 'Start over' }).getAttribute('href')).toEndWith('self-hosting/README.md#start-over');
  // As a grid the link would stand on a line of its own.
  expect(container.querySelector('[data-slot="alert-description"]')?.className).not.toContain('grid');

  await setupUser().click(screen.getByRole('button', { name: 'Check again' }));
  expect(onCheckAgain).toHaveBeenCalledTimes(1);

  rerender(<StacksLoadFailure error={missing} isChecking onCheckAgain={onCheckAgain} />);
  expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(true);
});

test('gives any other failure its cause and the same button', () => {
  render(<StacksLoadFailure error={new Error('database is down')} isChecking={false} onCheckAgain={() => {}} />);

  expect(screen.getByRole('alert').textContent).toBe('Failed to load stacks: database is down');
  expect(screen.getByRole('button', { name: 'Check again' })).toBeDefined();
});

test('says that the database does not answer, with no button because it tries again by itself', () => {
  render(<StacksLoadFailure error={new TaggedServerError('database_away', 'server wording')} isChecking onCheckAgain={() => {}} />);

  expect(screen.getByRole('alert').textContent).toBe('Could not load the stacks because the database does not answer. Trying again.');
  expect(screen.queryByRole('button')).toBeNull();
});
