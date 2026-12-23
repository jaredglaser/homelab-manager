import { execFile } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { loginInNewContext } from './auth/session-contract';
import { clearStacksRepositoryId, recordStacksRepositoryId } from './auth/session-db';

const BASE = 'http://localhost:3201';

function gitLsRemote(token: string): Promise<string> {
  const url = `http://git:${token}@localhost:3201/api/git/stacks`;
  return new Promise((resolve) => {
    execFile('git', ['ls-remote', url], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (_err, _stdout, stderr) => {
      resolve(stderr);
    });
  });
}

test.afterEach(clearStacksRepositoryId);

test('a git client and a viewer are told that the stacks repository is missing', async ({ browser }) => {
  // No folder holds this ID, so the server has to refuse whatever the lane left on disk.
  await recordStacksRepositoryId('an-id-no-folder-has');

  const admin = await loginInNewContext(browser, BASE, 'admin');
  await admin.page.goto(`${BASE}/settings`);
  await admin.page.getByRole('button', { name: 'Generate Token' }).click();
  const dialog = admin.page.getByRole('dialog', { name: 'Generate Git Token' });
  await dialog.getByLabel('Label').fill('missing repository');
  await dialog.getByRole('button', { name: 'Generate' }).click();
  const token = await dialog.locator('p.font-mono').innerText();
  await admin.context.close();

  expect(await gitLsRemote(token)).toContain(
    'The stacks repository is not in its folder. Check that its storage is mounted, then restart the web container.',
  );

  const viewer = await loginInNewContext(browser, BASE, 'viewer');
  await viewer.page.goto(`${BASE}/stacks`);
  await expect(viewer.page.getByRole('main').getByRole('alert')).toContainText('The stacks repository is not in its folder.');
  await expect(viewer.page.getByRole('button', { name: 'Check again' })).toBeEnabled();
  await viewer.context.close();
});
