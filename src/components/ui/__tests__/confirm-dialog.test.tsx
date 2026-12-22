import { describe, it, expect, mock } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import '@/lib/test/testing-library';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

function renderDialog(overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  const props = {
    open: true,
    title: 'Remove host',
    description: 'Remove server1? Its deploy history is deleted too.',
    confirmLabel: 'Remove',
    busy: false,
    onConfirm: mock(() => undefined),
    onClose: mock(() => undefined),
    ...overrides,
  };
  render(<ConfirmDialog {...props} />);
  return props;
}

describe('ConfirmDialog', () => {
  it('asks in an alert dialog with its title, description, Cancel and the confirm action', () => {
    renderDialog();
    const dialog = screen.getByRole('alertdialog', { name: 'Remove host' });
    expect(within(dialog).getByText('Remove server1? Its deploy history is deleted too.')).toBeDefined();
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Remove']);
  });

  it('names the dismiss button what the caller asks', () => {
    renderDialog({ cancelLabel: 'Keep editing' });
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Keep editing', 'Remove']);
  });

  it('confirms from the confirm button only', async () => {
    const user = setupUser();
    const props = renderDialog();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('closes without confirming on Cancel and on Escape', async () => {
    const user = setupUser();
    const props = renderDialog();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(props.onClose).toHaveBeenCalledTimes(2);
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('stays open on a backdrop click', async () => {
    const user = setupUser();
    const props = renderDialog();
    await user.click(document.querySelectorAll('[data-slot="alert-dialog-backdrop"]')[0]);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeDefined();
  });

  it('disables both buttons while busy, ignores Escape, and keeps the confirm label beside its spinner', async () => {
    const user = setupUser();
    const props = renderDialog({ busy: true });
    const confirm = screen.getByRole('button', { name: 'Remove' });
    expect(confirm.hasAttribute('disabled')).toBe(true);
    expect(confirm.querySelector('[data-slot="spinner"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
    await user.keyboard('{Escape}');
    await user.click(confirm);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeDefined();
  });

  it('shows no spinner while idle', () => {
    renderDialog();
    expect(document.querySelector('[data-slot="spinner"]')).toBeNull();
  });

  it('renders nothing while closed', () => {
    renderDialog({ open: false });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
