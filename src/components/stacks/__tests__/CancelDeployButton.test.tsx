import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CANCEL_BLOCKED_MESSAGES, CANCEL_FAILED_MESSAGE, cancelledDeployMessage, DEPLOY_ALREADY_ENDED_MESSAGE } from '@/lib/errors/agent-messages';
import type * as MuxConnectionModule from '@/lib/mux/mux-connection';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import { mockModule } from '@/lib/test/mock-module';
import { setupUser } from '@/lib/test/user-event';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';
import type * as StackFunctions from '@/data/stacks/functions';
import type * as ToastAtom from '@/hooks/toastAtom';
import type { StackDeployRecord } from '@/types/stacks';

const cancelDeploy = mock<(call: { data: { deployId: number } }) => Promise<{ deployId: number }>>();
const showToast = mock();

mockModule<typeof StackFunctions>('@/data/stacks/functions', (real) => ({ ...real, cancelDeploy }));
mockModule<typeof MuxConnectionModule>('@/lib/mux/mux-connection', (real) => ({ ...real, muxConnection: new FakeMuxConnection() }));
mockModule<typeof ToastAtom>('@/hooks/toastAtom', (real) => ({ ...real, useToast: () => ({ showToast }) }));

const { default: DeployHistoryList } = await import('../DeployHistoryList');

const running: StackDeployRecord = {
  id: 9, stack: 'plex', host: 'nas01', commitSha: 'a1b2c3d', envHash: '', status: 'in_progress', trigger: 'ui', action: 'deploy',
  forceRecreate: false, logs: null, createdAt: new Date().toISOString(), cancelState: 'possible',
};
const waiting: StackDeployRecord = { ...running, id: 10, status: 'queued', cancelState: undefined };

function renderRows(...records: StackDeployRecord[]) {
  const client = new QueryClient();
  const tree = (rows: StackDeployRecord[]) => <QueryClientProvider client={client}><DeployHistoryList records={rows} isLoading={false} /></QueryClientProvider>;
  const { rerender } = render(tree(records));
  return (...rows: StackDeployRecord[]) => rerender(tree(rows));
}

const cancelButton = () => screen.getByRole('button', { name: 'Cancel' });

describe('Cancel on a deploy', () => {
  beforeEach(() => {
    seedSession('operator');
    cancelDeploy.mockReset();
    cancelDeploy.mockResolvedValue({ deployId: 9 });
    showToast.mockClear();
  });

  it('cancels at once, and the row then shows what happened', async () => {
    const show = renderRows(running);
    await setupUser().click(cancelButton());
    expect(cancelDeploy).toHaveBeenCalledWith({ data: { deployId: 9 } });

    show({ ...running, status: 'cancelled', cancelState: undefined, logs: cancelledDeployMessage() });
    expect(screen.getByText('Cancelled')).toBeDefined();
    expect(screen.getByText(cancelledDeployMessage())).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('is offered on a waiting push too', async () => {
    renderRows(waiting);
    await setupUser().click(cancelButton());
    expect(cancelDeploy).toHaveBeenCalledWith({ data: { deployId: 10 } });
  });

  it('cannot be pressed again while the deploy is stopping', () => {
    renderRows({ ...running, cancelState: 'cancelling' });
    expect(cancelButton()).toHaveProperty('disabled', true);
  });

  it('says why it cannot be pressed while a container is being replaced', async () => {
    renderRows({ ...running, cancelState: 'replacing' });
    const user = setupUser();
    await user.hover(cancelButton());
    expect(await findOpenTooltip()).toBe(CANCEL_BLOCKED_MESSAGES.replacing);
    await user.click(cancelButton());
    expect(cancelDeploy).not.toHaveBeenCalled();
  });

  it('is missing when the agent of the host cannot cancel, and on an ended deploy', () => {
    renderRows({ ...running, cancelState: undefined }, { ...running, id: 8, status: 'succeeded', cancelState: undefined });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('is disabled for a viewer with the role as the reason', () => {
    seedSession('viewer');
    renderRows({ ...running, cancelState: 'replacing' });
    expect(roleReasonOf(cancelButton())).toBe(VIEWER_DENIED_COPY);
  });

  it.each([
    ['the reason of a refusal', new TaggedServerError('cancel_refused', DEPLOY_ALREADY_ENDED_MESSAGE), DEPLOY_ALREADY_ENDED_MESSAGE],
    ['a general message for any other failure', new Error('ECONNRESET'), CANCEL_FAILED_MESSAGE],
  ])('shows %s', async (_what, error, message) => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    cancelDeploy.mockRejectedValue(error);
    renderRows(running);
    await setupUser().click(cancelButton());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(message, 'error'));
    errorSpy.mockRestore();
  });
});
