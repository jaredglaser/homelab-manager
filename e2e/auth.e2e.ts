import { test, expect, overrideServerFn } from './fixtures';

test('redirects to /login when there is no session', async ({ page }) => {
  await overrideServerFn(page, 'getSession', null);
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText(/sign in/i).first()).toBeVisible();
});

// Every text has a word for word expectation here, the only place that repeats them.
const FAILURE_TEXTS = {
  provider_unreachable:
    'Sign-in failed because your sign-in provider could not be reached. Check that it is running and that OIDC_ISSUER_URL is right, then try again.',
  certificate_untrusted:
    'Sign-in failed because the certificate of your sign-in provider is not trusted. If it is your own certificate, follow "Provider with a private certificate" in the self-hosting guide.',
  client_refused:
    'Sign-in failed because your sign-in provider refused this app. Check OIDC_CLIENT_ID and OIDC_CLIENT_SECRET in .env, then run docker compose up -d.',
  sign_in_expired: 'This sign-in is no longer valid. Press Sign in to start again.',
  unexpected: 'Sign-in failed. The reason is in the log: run docker compose logs web on the server.',
};

test('the sign-in page shows our own text for each reason, and the general one for any other', async ({ page }) => {
  for (const [reason, text] of Object.entries(FAILURE_TEXTS)) {
    await page.goto(`/login?error=${reason}`);
    await expect(page.getByRole('alert')).toHaveText(text);
  }
  for (const madeUp of ['Call+0800+123', '%3Cb%3Ehi%3C%2Fb%3E', '1', '%5B%22a%22%5D', '']) {
    await page.goto(`/login?error=${madeUp}`);
    await expect(page.getByRole('alert')).toHaveText(FAILURE_TEXTS.unexpected);
  }
  await page.goto('/login');
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('the no access page says what to check and offers another account', async ({ page }) => {
  await page.goto('/denied');
  await expect(page.getByRole('heading', { name: "You don't have access to this application" })).toBeVisible();
  await expect(
    page.getByText(
      'You are signed in, but none of your groups gives access to this app. Ask your administrator to check the names of your groups in the sign-in provider.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Sign in with another account', exact: true })).toBeVisible();
});

test('a real (non-synthetic) user surfaces the account menu', async ({ page }) => {
  await overrideServerFn(page, 'getSession', {
    id: 7,
    email: 'op@example.com',
    name: 'Operator',
    role: 'operator',
  });
  await page.goto('/docker');
  await expect(page).toHaveURL(/\/docker$/);

  const accountMenu = page.getByRole('button', { name: 'Account menu' });
  await expect(accountMenu).toBeVisible();
  await accountMenu.click();
  await expect(page.getByRole('menuitem', { name: /log out/i })).toBeVisible();
});

test('the auth-disabled (synthetic admin) session hides the account menu', async ({ page }) => {
  // The default mock session is the synthetic admin (AUTH_DISABLED path), which
  // useAuth treats as "no real user", so the account menu must not render.
  await page.goto('/docker');
  await expect(page).toHaveURL(/\/docker$/);
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0);
});
