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
    composeDirty: false,
    ...overrides,
  };
}

const UNSAVED = 'You have unsaved changes in the Compose tab. They stay there. If you save them, they replace the version you roll back to.';

describe('RollbackDialog', () => {
  it('asks in the shared confirm, with its words and buttons', () => {
    render(<RollbackDialog {...createProps()} />);
    const dialog = screen.getByRole('alertdialog', { name: 'Rollback plex?' });
    expect(dialog.querySelector('p')?.textContent).toBe('This puts the compose file of commit a1b2c3d back as a new commit and deploys it. The containers are recreated. If you push from your own clone, run git pull first.');
    expect([...dialog.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['a1b2c3d', 'git pull']);
    expect(within(dialog).queryByText(UNSAVED)).toBeNull();
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Confirm Rollback']);
  });

  it('says what happens to unsaved changes in the Compose tab', () => {
    render(<RollbackDialog {...createProps({ composeDirty: true })} />);
    expect(screen.getByText(UNSAVED)).toBeDefined();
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
