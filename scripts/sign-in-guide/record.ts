// Remakes the pictures in self-hosting/sign-in.md: bun scripts/sign-in-guide/record.ts [folder]
// Run it when the sign-in pages of Homelab Manager or of Pocket ID change, or the files printed in the guides.
// It takes those files from the blocks below a `<!-- file: ... -->` line, so keep these lines in the guides.
// Needs Docker, ffmpeg, certutil (libnss3-tools) and Playwright's Chromium, or another one in CHROMIUM_PATH.
// HLM_IMAGE_TAG picks Homelab Manager's image (default main), RECORD_PORT the local port (default 18443).
import { $ } from 'bun';
import { chromium, type Locator, type Page } from '@playwright/test';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');
const out = process.argv[2] ?? join(root, 'self-hosting/images/sign-in');
const port = Number(process.env.RECORD_PORT ?? 18443);
const NAME = 'sign-in-guide';
// Outside the guide's folder, so that it can't be committed with the pictures.
const FAILURE_PICTURE = join(tmpdir(), `${NAME}-failed.png`);
const VIEW = { width: 1200, height: 760 };

const guides = await Promise.all(['https-with-caddy.md', 'sign-in.md'].map((name) => Bun.file(join(root, 'self-hosting', name)).text()));
const work = await mkdtemp(join(tmpdir(), `${NAME}-`));
const DIRS = { caddy: join(work, 'caddy'), 'pocket-id': join(work, 'pocket-id'), 'homelab-manager': join(work, 'homelab-manager') };
type Stack = keyof typeof DIRS;

// The recording runs the marked files as printed. The guides' commands and the Cloudflare files are not tested here.
function guideFile(path: string): string {
  // A block inside a list item is indented with it.
  const match = new RegExp(`^( *)<!-- file: ${path.replaceAll('.', '\\.')} -->\\n *\`\`\`\\w+\\n([\\s\\S]*?)\\n *\`\`\``, 'm').exec(guides.join('\n'));
  if (!match) throw new Error(`The guides have no block for ${path}`);
  const [, indent, body] = match;
  return `${body.split('\n').map((line) => line.slice(indent.length)).join('\n')}\n`;
}

function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`Expected "${from}" in the guide's files`);
  return text.replace(from, to);
}

const randomKey = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');

const override = (stack: Stack) => (stack === 'homelab-manager' ? ['-f', 'docker-compose.override.yml'] : []);
const compose = (stack: Stack, ...args: string[]) => $`docker compose -p ${NAME}-${stack} -f docker-compose.yml ${override(stack)} -f recording.yml ${args}`.cwd(DIRS[stack]).quiet();

async function writeFiles() {
  for (const dir of Object.values(DIRS)) await mkdir(dir);
  const copy = (path: string) => Bun.write(join(work, path), guideFile(path));
  await copy('caddy/docker-compose.yml');
  await copy('pocket-id/docker-compose.yml');
  await Bun.write(join(work, 'pocket-id/.env'), swap(guideFile('pocket-id/.env'), 'paste-a-new-key-here', randomKey()));
  await Bun.write(join(work, 'homelab-manager/docker-compose.yml'), Bun.file(join(root, 'self-hosting/docker-compose.yml')));
  await copy('homelab-manager/docker-compose.override.yml');

  // Nothing here is reachable from other machines: the names work only inside this Docker network and this browser.
  const shared = `networks:\n  shared: { external: true, name: ${NAME} }\n`;
  await Bun.write(join(work, 'caddy/recording.yml'), `services:
  caddy:
    ports: !override ["127.0.0.1:${port}:443"]
    extra_hosts: !reset []
    networks:
      shared: { aliases: [id.example.com] }
${shared}`);
  await Bun.write(join(work, 'pocket-id/recording.yml'), `services:
  pocket-id:
    ports: !reset []
    environment: { ANALYTICS_DISABLED: "true" }
    networks:
      shared: { aliases: [pocket.internal] }
${shared}`);
  await Bun.write(join(work, 'homelab-manager/recording.yml'), `services:
  web:
    ports: !reset []
    networks:
      homelab-network: {}
      shared: { aliases: [homelab-manager.internal] }
${shared}`);
  const caddyfile = swap(swap(guideFile('caddy/conf/Caddyfile'), 'host.docker.internal:1411', 'pocket.internal:1411'), 'host.docker.internal:3000', 'homelab-manager.internal:3000');
  await Bun.write(join(work, 'caddy/conf/Caddyfile'), caddyfile);
}

async function writeHomelabManagerEnv(clientId: string, secret: string) {
  const oidc = swap(swap(guideFile('homelab-manager/.env'), 'paste-the-client-id-here', clientId), 'paste-the-client-secret-here', secret);
  await Bun.write(
    join(work, 'homelab-manager/.env'),
    `POSTGRES_DB=homelab\nPOSTGRES_USER=homelab\nPOSTGRES_PASSWORD=${databasePassword}\nMASTER_KEY=${masterKey}\nHLM_IMAGE_TAG=${process.env.HLM_IMAGE_TAG ?? 'main'}\n${oidc}`,
  );
}
const databasePassword = crypto.randomUUID();
const masterKey = randomKey();

async function cleanUp() {
  for (const project of Object.keys(DIRS)) {
    await $`docker compose -p ${NAME}-${project} down -v --remove-orphans`.quiet().nothrow();
  }
  await $`docker network rm ${NAME}`.quiet().nothrow();
}

class Recorder {
  private frames: { file: string; seconds: number }[] = [];
  constructor(private page: Page) {}

  async frame(seconds = 1.2) {
    const file = join(work, `frame-${crypto.randomUUID()}.png`);
    await this.page.screenshot({ path: file });
    this.frames.push({ file, seconds });
  }

  async fill(target: Locator, text: string) {
    await target.fill(text);
    await this.frame(0.9);
  }

  async click(target: Locator, ready: Locator) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error('The next thing to click is not visible');
    await this.page.evaluate(({ x, y, width, height }) => {
      const ring = document.createElement('div');
      ring.id = 'guide-ring';
      ring.style.cssText = `position:fixed;left:${x - 5}px;top:${y - 5}px;width:${width + 10}px;height:${height + 10}px;border:4px solid crimson;border-radius:14px;z-index:2147483647;pointer-events:none`;
      document.body.append(ring);
    }, box);
    await this.frame(1.1);
    await this.page.evaluate(() => document.getElementById('guide-ring')?.remove());
    await target.click();
    await ready.first().waitFor();
    await this.settle();
  }

  // Dialogs and toasts slide in. A frame taken meanwhile would show them half way.
  async settle() {
    await this.page.waitForTimeout(600);
  }

  async still(name: string, clip?: { x: number; y: number; width: number; height: number }) {
    const file = join(work, `${name}.png`);
    await this.page.screenshot({ path: file, clip });
    await $`ffmpeg -loglevel error -y -i ${file} -vf ${'split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none'} ${join(out, `${name}.png`)}`;
  }

  async gif(name: string) {
    const list = this.frames.map(({ file, seconds }) => `file '${file}'\nduration ${seconds}`).join('\n');
    const last = this.frames[this.frames.length - 1].file;
    const listFile = join(work, `${name}.txt`);
    await Bun.write(listFile, `${list}\nfile '${last}'\n`);
    const filter = 'scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle';
    await $`ffmpeg -loglevel error -y -f concat -safe 0 -i ${listFile} -vf ${filter} -fps_mode vfr -loop 0 ${join(out, `${name}.gif`)}`;
    this.frames = [];
  }
}

async function recordPocketId(page: Page, rec: Recorder): Promise<{ clientId: string; secret: string }> {
  const button = (name: string | RegExp) => page.getByRole('button', { name });
  const dialog = page.getByRole('dialog');

  await page.goto('https://id.example.com');
  await button('Create admin account').waitFor();
  await rec.settle();
  await rec.frame(1.5);
  await rec.fill(page.getByLabel('First name'), 'Admin');
  await rec.fill(page.getByLabel('Username'), 'admin');
  await rec.fill(page.getByLabel('Email address'), 'admin@example.com');
  await rec.click(button('Create admin account'), page.getByText('Which features do you want to enable?'));
  await rec.click(button('Continue'), button('Add passkey'));
  await rec.click(button('Add passkey'), page.getByText('Add a backup passkey'));
  await rec.frame(3);
  await rec.gif('1-create-account');

  await page.getByRole('link', { name: 'Groups' }).click();
  await button('Add group').waitFor();
  await rec.settle();
  await rec.click(button('Add group').first(), page.locator('#friendly-name'));
  await rec.fill(page.locator('#friendly-name'), 'homelab-admins');
  await rec.frame(1.5);
  await rec.fill(page.locator('#name'), 'homelab-admins');
  await rec.still('2-group-name', { x: 640, y: 10, width: 545, height: 280 });
  await rec.click(dialog.getByRole('button', { name: 'Add group' }), page.getByRole('tab', { name: /^Members/ }));
  await rec.click(page.getByRole('tab', { name: /^Members/ }), button('Add members'));
  await rec.click(button('Add members'), dialog.getByText('admin@example.com'));
  await rec.click(dialog.getByRole('checkbox'), dialog.getByRole('button', { name: 'Add 1 member' }));
  await rec.click(dialog.getByRole('button', { name: 'Add 1 member' }), page.getByText('1 member', { exact: true }));
  await rec.frame(3);
  await rec.gif('2-create-group');

  await page.getByText('Members added').waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Clients' }).click();
  await button('Add client').first().waitFor();
  await rec.settle();
  await rec.click(button('Add client').first(), page.locator('#callback-url'));
  await rec.fill(page.locator('#name'), 'Homelab Manager');
  await rec.fill(page.locator('#callback-url'), 'https://homelab.example.com/api/auth/callback');
  await rec.click(dialog.getByRole('button', { name: 'Create client' }), page.getByText('Connection details'));
  await rec.frame(3);
  const secret = (await page.getByTestId('created-client-secret').innerText()).trim();
  const clientId = new URL(page.url()).pathname.split('/').pop() ?? '';
  await rec.still('3-client-values', { x: 276, y: 250, width: 904, height: 392 });
  const logoutUrl = page.getByPlaceholder('https://app.example.com/logout');
  await rec.click(button(/^Advanced/), logoutUrl);
  await logoutUrl.scrollIntoViewIfNeeded();
  await rec.fill(logoutUrl, 'https://homelab.example.com/login');
  await rec.click(button('Add').last(), button('Save'));
  await rec.still('3-logout-url', { x: 276, y: 150, width: 904, height: 600 });
  await rec.click(button('Save'), page.getByText('Changes saved').first());
  await rec.click(page.getByRole('tab', { name: /^Access/ }), button('Allow groups'));
  await rec.click(button('Allow groups'), dialog.getByText('homelab-admins').first());
  await rec.click(dialog.getByRole('checkbox'), dialog.getByRole('button', { name: 'Allow 1 group' }));
  await rec.click(dialog.getByRole('button', { name: 'Allow 1 group' }), page.getByRole('main').getByText('homelab-admins').first());
  await rec.frame(3);
  await rec.gif('3-add-client');
  return { clientId, secret };
}

async function recordSignIn(page: Page, rec: Recorder) {
  const signIn = page.getByRole('link', { name: 'Sign in' });
  await page.goto('https://homelab.example.com');
  await signIn.waitFor();
  const consent = page.getByRole('button', { name: /continue to homelab manager/i });
  const passkey = page.getByRole('button', { name: /passkey/i }).first();
  const stay = page.getByRole('button', { name: 'Stay signed in', exact: true });
  await rec.frame(1.5);
  await rec.click(signIn, passkey);
  await rec.click(passkey, stay);
  await rec.click(stay, consent);
  await rec.click(consent, page.getByText('No data'));
  await rec.frame(3);
  await rec.gif('4-first-sign-in');
}

async function record() {
  await writeFiles();
  await $`docker network create ${NAME}`.quiet();
  await Promise.all([compose('caddy', 'up', '-d', '--wait'), compose('pocket-id', 'up', '-d', '--wait')]);
  const rootCertificate = join(work, 'homelab-manager/oidc-ca.crt');
  await compose('caddy', 'cp', 'caddy:/data/caddy/pki/authorities/local/root.crt', rootCertificate);

  const nss = join(work, '.pki/nssdb');
  await mkdir(nss, { recursive: true });
  await $`certutil -N -d sql:${nss} --empty-password`;
  await $`certutil -A -d sql:${nss} -n guide -t C,, -i ${rootCertificate}`;

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    env: { PATH: process.env.PATH ?? '', HOME: work },
    args: [`--host-resolver-rules=MAP *.example.com:443 127.0.0.1:${port}`, '--proxy-server=direct://'],
  });
  await writeHomelabManagerEnv('later', 'later');
  const database = compose('homelab-manager', 'up', '-d', '--wait', 'postgres', 'worker');
  try {
    const context = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 2, colorScheme: 'light', locale: 'en-US' });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const devtools = await context.newCDPSession(page);
    await devtools.send('WebAuthn.enable');
    await devtools.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const rec = new Recorder(page);
    try {
      const { clientId, secret } = await recordPocketId(page, rec);
      await database;
      await writeHomelabManagerEnv(clientId, secret);
      await compose('homelab-manager', 'up', '-d', '--wait', 'web');
      await context.clearCookies();
      await recordSignIn(page, rec);
    } catch (error) {
      await page.screenshot({ path: FAILURE_PICTURE });
      console.error(`The page at the moment of the error: ${FAILURE_PICTURE}`);
      throw error;
    }
  } finally {
    await Promise.allSettled([database]);
    await browser.close();
  }
}

await mkdir(out, { recursive: true });
await cleanUp();
try {
  await record();
} finally {
  await cleanUp();
  await rm(work, { recursive: true, force: true });
}
for (const name of [...new Bun.Glob('*.{png,gif}').scanSync(out)].sort()) {
  console.info(`${name} ${Math.round((await stat(join(out, name))).size / 1024)} KB`);
}
