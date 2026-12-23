import { afterEach, expect, mock, test } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import StacksRepositoryMissing from '../StacksRepositoryMissing';

afterEach(cleanup);

test('says what is wrong, links the guide and checks again on request', async () => {
  const onCheckAgain = mock(() => {});
  const { container, rerender } = render(<StacksRepositoryMissing isChecking={false} onCheckAgain={onCheckAgain} />);

  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    'The stacks repository is not in its folder. Check that its storage is mounted, restart the web container, then press Check again. If you removed or replaced the repository on purpose, follow "Start over" in the guide.',
  );
  expect(screen.getByRole('link', { name: 'Start over' }).getAttribute('href')).toEndWith('self-hosting/README.md#start-over');

  await setupUser().click(screen.getByRole('button', { name: 'Check again' }));
  expect(onCheckAgain).toHaveBeenCalledTimes(1);

  rerender(<StacksRepositoryMissing isChecking onCheckAgain={onCheckAgain} />);
  expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(true);
});
