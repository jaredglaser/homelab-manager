import { test, expect } from './fixtures';
import { registerFormMessageTests } from './form-messages';

test('public demo boots with banner and mocked data', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveURL(/\/docker$/);
  await expect(page.getByText('Demo mode')).toBeVisible();
  await expect(page.getByText('plex', { exact: false }).first()).toBeVisible();
});

test.describe('the form messages from each button', () => {
  registerFormMessageTests({ demo: true });
});
