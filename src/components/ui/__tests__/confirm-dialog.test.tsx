import { describe, it, expect, mock } from 'bun:test';
import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { withSlowFade } from '@/lib/test/slow-fade';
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

  it('shows only the title and the buttons without a description', () => {
    renderDialog({ description: undefined });
    const dialog = screen.getByRole('alertdialog', { name: 'Remove host' });
    expect(dialog.textContent).toBe('Remove hostCancelRemove');
    expect(dialog.getAttribute('aria-describedby')).toBeNull();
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
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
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

  it('keeps its last text while it fades out, and shows new text when it opens again', async () => {
    const props = { busy: false, onConfirm: () => undefined, onClose: () => undefined };
    const forHost = (name: string) => ({ ...props, open: name !== '', title: `Remove ${name}`, description: <>Remove <strong>{name}</strong>?</>, children: name && <pre>clean up {name}</pre>, confirmLabel: `Remove ${name}`, error: name === 'server1' ? 'server1 stayed.' : null });
    const view = render(<ConfirmDialog {...forHost('server1')} />);
    const popup = screen.getByRole('alertdialog');
    const text = popup.textContent;
    expect(text).toContain('Remove server1?clean up server1');
    await withSlowFade(async (fadedOut) => {
      view.rerender(<ConfirmDialog {...forHost('')} />);
      await waitFor(() => expect(popup.hasAttribute('data-closed')).toBe(true));
      expect(popup.textContent).toBe(text);
      fadedOut();
      await waitFor(() => expect(document.contains(popup)).toBe(false));
    });
    view.rerender(<ConfirmDialog {...forHost('server2')} />);
    expect(screen.getByRole('alertdialog').textContent).toBe(text.replace('server1 stayed.', '').replaceAll('server1', 'server2'));
  });

  it('confirms once when a second click comes while it fades out', async () => {
    const user = setupUser();
    const onConfirm = mock(() => undefined);
    function Caller() {
      const [open, setOpen] = useState(true);
      return <ConfirmDialog open={open} title="Rollback?" description="Redeploy it?" confirmLabel="Confirm" busy={false} onConfirm={() => { setOpen(false); onConfirm(); }} onClose={() => setOpen(false)} />;
    }
    render(<Caller />);
    const confirm = screen.getByRole('button', { name: 'Confirm' });
    await withSlowFade(async (fadedOut) => {
      await user.dblClick(confirm);
      expect(document.contains(confirm)).toBe(true);
      fadedOut();
      await waitFor(() => expect(document.contains(confirm)).toBe(false));
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('announces an error under its text, and none without one', () => {
    const props = { open: true, title: 'Delete', description: 'Delete it?', confirmLabel: 'Delete', busy: false, onConfirm: () => undefined, onClose: () => undefined };
    const view = render(<ConfirmDialog {...props} error="It failed." />);
    expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe('It failed.');
    view.rerender(<ConfirmDialog {...props} error={null} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders nothing while closed', () => {
    renderDialog({ open: false });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
