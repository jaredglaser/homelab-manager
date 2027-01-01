import { expect, it, mock, spyOn } from 'bun:test';

await mock.module('@/lib/clients/database-client', () => ({
  databaseConnectionManager: { getClient: () => Promise.reject(new Error('there is no database in the build')) },
}));

it('starts nothing while the build renders the empty page', async () => {
  const info = spyOn(console, 'info').mockImplementation(() => undefined);
  process.env.TSS_PRERENDERING = 'true';
  const { initServer } = await import('@/lib/server-init');
  initServer();
  delete process.env.TSS_PRERENDERING;
  expect(info).not.toHaveBeenCalled();
  info.mockRestore();
});
