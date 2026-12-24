import { describe, it, expect, mock } from 'bun:test';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import RollbackDialog from '../RollbackDialog';

function createProps(overrides?: Partial<Parameters<typeof RollbackDialog>[0]>) {
  return {
    open: true,
    onClose: mock(() => {}),
    onConfirm: mock(() => {}),
    stackName: 'plex',
    commitSha: 'a1b2c3d4e5f6',
    ...overrides,
  };
}

describe('RollbackDialog', () => {
  it('asks in the shared confirm, with its words and buttons', () => {
    render(<RollbackDialog {...createProps()} />);
    const dialog = screen.getByRole('alertdialog', { name: 'Rollback plex?' });
    expect(dialog.querySelector('p')?.textContent).toBe('This will redeploy commit a1b2c3d4e5f6. Containers will be recreated with the previous compose configuration.');
    expect(within(dialog).getByText('a1b2c3d4e5f6').tagName).toBe('CODE');
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Confirm Rollback']);
  });

  it('calls onClose when Cancel is clicked', () => {
    const onClose = mock(() => {});
    render(<RollbackDialog {...createProps({ onClose })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape, and stays open on a click outside', async () => {
    const user = setupUser();
    const onClose = mock(() => {});
    render(<RollbackDialog {...createProps({ onClose })} />);
    await user.click(document.querySelector('[data-slot$="dialog-backdrop"]')!);
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onConfirm when Confirm Rollback is clicked', () => {
    const onConfirm = mock(() => {});
    render(<RollbackDialog {...createProps({ onConfirm })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Rollback' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('does not render when open is false', () => {
    render(<RollbackDialog {...createProps({ open: false })} />);
    expect(screen.queryByText('Rollback plex?')).toBeNull();
  });
});
