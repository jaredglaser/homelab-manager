import { describe, it, expect, mock } from 'bun:test';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy';
import CreateStackDialog from '../CreateStackDialog';

const TAKEN: ServerFailureCopy = { message: 'A stack with this name already exists. Choose another name.', field: 'stackName' };

function refusing(refusal: ServerFailureCopy | null) {
  return mock(() => Promise.resolve(refusal));
}

async function submitValidName() {
  const user = setupUser();
  await user.type(screen.getByLabelText('Stack Name'), 'my-app');
  await user.click(screen.getByRole('button', { name: 'Create Stack' }));
  return user;
}

const defaultHosts = ['server1', 'server2'];

const defaultProps = {
  open: true,
  onClose: mock(() => {}),
  onSubmit: refusing(null),
  hosts: defaultHosts,
  isLoading: false,
};

describe('CreateStackDialog', () => {
  it('renders stack name input', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.getByLabelText('Stack Name')).toBeDefined();
  });

  it('renders host select with provided hosts', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.getByText('server1')).toBeDefined();
  });

  it('renders deploy mode radio group', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.getByText('Auto')).toBeDefined();
    expect(screen.getByText('Manual')).toBeDefined();
  });

  it('renders Cancel and Create Stack buttons', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.getByText('Cancel')).toBeDefined();
    expect(screen.getAllByText('Create Stack').length).toBeGreaterThan(0);
  });

  it('keeps Create Stack on with the name empty, and pressing it asks for a name, focuses the field and sends nothing', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const btn = screen.getByRole('button', { name: 'Create Stack' });
    expect(btn.hasAttribute('disabled')).toBe(false);
    await user.click(btn);
    expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this stack.');
    expect(document.activeElement).toBe(screen.getByLabelText('Stack Name'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('clears the message from Create Stack as a valid name is typed, without leaving the field', async () => {
    const user = setupUser();
    render(<CreateStackDialog {...defaultProps} />);
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await screen.findByRole('alert');
    const input = screen.getByLabelText('Stack Name');
    await user.type(input, 'my-app');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(document.activeElement).toBe(input);
  });

  it('runs the same check for Enter in the name field', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Stack Name'), 'bad name{Enter}');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Start with a letter, then use only letters, numbers, hyphens and underscores.',
    );
    expect(onSubmit).not.toHaveBeenCalled();
    await user.clear(screen.getByLabelText('Stack Name'));
    await user.type(screen.getByLabelText('Stack Name'), 'my-app{Enter}');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ stackName: 'my-app', host: 'server1', autoDeploy: false }));
  });

  it('sends nothing for Enter while the stack is being created', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    const view = render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Stack Name'), 'my-app{Enter}');
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    view.rerender(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} isLoading={true} />);
    expect(screen.getByRole('button', { name: 'Create Stack' }).hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows error for invalid stack name starting with number', async () => {
    render(<CreateStackDialog {...defaultProps} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: '1invalid' } });
    fireEvent.blur(input);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Start with a letter, then use only letters, numbers, hyphens and underscores.',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('shows error for invalid stack name with spaces', async () => {
    render(<CreateStackDialog {...defaultProps} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'bad name' } });
    fireEvent.blur(input);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Start with a letter, then use only letters, numbers, hyphens and underscores.',
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('does not show error for valid stack name', () => {
    render(<CreateStackDialog {...defaultProps} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'my-stack_1' } });
    expect(screen.queryByText((t) => t.includes('Start with a letter'))).toBeNull();
  });

  it('Create Stack button enabled for valid name and host', () => {
    render(<CreateStackDialog {...defaultProps} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'mystack' } });
    const btn = screen.getByRole('button', { name: 'Create Stack' });
    expect(btn.hasAttribute('disabled')).toBe(false);
  });

  it('Create Stack button disabled while isLoading', () => {
    render(<CreateStackDialog {...defaultProps} isLoading={true} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'mystack' } });
    const btn = screen.getByRole('button', { name: 'Create Stack' });
    expect(btn.hasAttribute('disabled')).toBe(true);
  });

  it('calls onSubmit with correct data when submitted', async () => {
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({
      stackName: 'mystack',
      host: 'server1',
      autoDeploy: false,
    });
  });

  it('calls onSubmit with autoDeploy true when Auto is selected', async () => {
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const input = screen.getByLabelText('Stack Name');
    fireEvent.change(input, { target: { value: 'mystack' } });
    // Click the Auto radio
    const autoRadio = screen.getByDisplayValue('auto');
    fireEvent.click(autoRadio);
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      stackName: 'mystack',
      host: 'server1',
      autoDeploy: true,
    }));
  });

  it('calls onSubmit with the newly selected host', async () => {
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);

    // Enter a valid stack name
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'myapp' } });

    // Open Select and choose server2
    fireEvent.click(screen.getByRole('combobox'));
    const option = await screen.findByRole('option', { name: 'server2' });
    fireEvent.pointerDown(option);
    fireEvent.pointerUp(option);
    fireEvent.click(option);

    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ stackName: 'myapp', host: 'server2', autoDeploy: false }));
  });

  it('asks for a name when the field is left empty', async () => {
    const user = setupUser();
    render(<CreateStackDialog {...defaultProps} />);
    await user.click(screen.getByLabelText('Stack Name'));
    await user.tab();
    expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this stack.');
  });

  it('sends nothing for an invalid name', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Stack Name'), 'bad name');
    await user.tab();
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('says at the top of the dialog where to add a host when there is none to pick, with Create Stack off', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} hosts={[]} onSubmit={onSubmit} />);
    const notice = screen.getByRole('status');
    expect(notice.textContent).toBe('Add a host under Settings, then Managed Hosts.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(notice.compareDocumentPosition(screen.getByLabelText('Stack Name')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.type(screen.getByLabelText('Stack Name'), 'my-app{Enter}');
    expect(screen.queryByText('Select a target host.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create Stack' }).hasAttribute('disabled')).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('turns Create Stack on and drops the notice when a host arrives while open', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    const view = render(<CreateStackDialog {...defaultProps} hosts={[]} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Stack Name'), 'my-app');
    view.rerender(<CreateStackDialog {...defaultProps} hosts={['server3']} onSubmit={onSubmit} />);
    expect(screen.queryByText('Add a host under Settings, then Managed Hosts.')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ stackName: 'my-app', host: 'server3', autoDeploy: false }));
  });

  it('sends the name without the spaces around it', async () => {
    const user = setupUser();
    const onSubmit = refusing(null);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Stack Name'), '  my-app ');
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ stackName: 'my-app', host: 'server1', autoDeploy: false }));
  });

  it('puts a name the server says is taken under the name field and clears it when the name is edited', async () => {
    render(<CreateStackDialog {...defaultProps} onSubmit={refusing(TAKEN)} />);
    const user = await submitValidName();
    expect((await screen.findByRole('alert')).textContent).toBe('A stack with this name already exists. Choose another name.');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByLabelText('Stack Name').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('button', { name: 'Create Stack' }).hasAttribute('disabled')).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Stack Name')));
    await user.type(screen.getByLabelText('Stack Name'), '2');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it.each([
    ['Target Host', 'host', 'The value for "Target host" was not accepted. Check it and try again.'],
    ['Deploy Mode', 'autoDeploy', 'The value for "Deploy mode" was not accepted. Check it and try again.'],
  ])('puts a refused %s under that field', async (label, field, message) => {
    render(<CreateStackDialog {...defaultProps} onSubmit={refusing({ message, field })} />);
    await submitValidName();
    const alert = await screen.findByText(message);
    expect(alert.closest('[data-slot="field"]')?.textContent).toContain(label);
    expect(alert.closest('[data-slot="alert"]')).toBeNull();
    expect(document.getElementById(field === 'host' ? 'target-host' : 'deploy-mode')?.getAttribute('aria-invalid')).toBe('true');
    const focused = field === 'host' ? document.getElementById('target-host') : screen.getByRole('radio', { checked: true });
    await waitFor(() => expect(document.activeElement).toBe(focused));
  });

  it('names the Deploy Mode group by its label', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.getByRole('radiogroup', { name: 'Deploy Mode' })).toBeDefined();
  });

  it('shows the same taken name again after an attempt in between succeeded', async () => {
    const onSubmit = refusing(TAKEN);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const user = await submitValidName();
    await screen.findByRole('alert');
    onSubmit.mockImplementation(() => Promise.resolve(null));
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    onSubmit.mockImplementation(() => Promise.resolve(TAKEN));
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    expect((await screen.findByRole('alert')).textContent).toBe(TAKEN.message);
    expect(onSubmit).toHaveBeenCalledTimes(3);
  });

  it('puts a refused host at the top when the dialog shows no host to pick', async () => {
    const message = 'The value for "Target host" was not accepted. Check it and try again.';
    render(<CreateStackDialog {...defaultProps} hosts={['server1']} onSubmit={refusing({ message, field: 'host' })} />);
    await submitValidName();
    expect((await screen.findByText(message)).closest('[data-slot="alert"]')).not.toBeNull();
  });

  it('puts a refusal with no field at the top of the dialog, and drops it on the next press', async () => {
    const onSubmit = refusing({ message: 'Something went wrong', field: null });
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const user = await submitValidName();
    expect((await screen.findByText('Something went wrong')).closest('[data-slot="alert"]')).not.toBeNull();
    onSubmit.mockImplementation(() => Promise.resolve(null));
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(screen.queryByText('Something went wrong')).toBeNull());
  });

  it('drops a taken-name message when the dialog is closed and opened again', async () => {
    const view = render(<CreateStackDialog {...defaultProps} onSubmit={refusing(TAKEN)} />);
    await submitValidName();
    await screen.findByRole('alert');
    view.rerender(<CreateStackDialog {...defaultProps} open={false} />);
    view.rerender(<CreateStackDialog {...defaultProps} />);
    expect(await screen.findByLabelText('Stack Name')).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends one request when Create Stack is pressed twice before the first settles', async () => {
    let settle: (refusal: ServerFailureCopy | null) => void = () => undefined;
    const pending = new Promise<ServerFailureCopy | null>((resolve) => { settle = resolve; });
    const onSubmit = mock(() => pending);
    render(<CreateStackDialog {...defaultProps} onSubmit={onSubmit} />);
    const user = await submitValidName();
    await user.click(screen.getByRole('button', { name: 'Create Stack' }));
    await user.type(screen.getByLabelText('Stack Name'), '{Enter}');
    await act(async () => { settle(null); await pending; });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when Cancel is clicked', () => {
    const onClose = mock(() => {});
    render(<CreateStackDialog {...defaultProps} onClose={onClose} />);
    fireEvent.click(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not render when open is false', () => {
    render(<CreateStackDialog {...defaultProps} open={false} />);
    expect(screen.queryByLabelText('Stack Name')).toBeNull();
  });

  it('shows no alert before anything is pressed', () => {
    render(<CreateStackDialog {...defaultProps} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stays open on Escape while the stack is being created', async () => {
    const user = setupUser();
    const onClose = mock(() => undefined);
    render(<CreateStackDialog {...defaultProps} isLoading={true} onClose={onClose} />);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(0);
    expect(screen.queryAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Create Stack' }).hasAttribute('disabled')).toBe(true);
  });
});
