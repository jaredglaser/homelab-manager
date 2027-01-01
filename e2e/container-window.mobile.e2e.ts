import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { generateDockerInventorySnapshot } from '@/lib/mock/generators/docker';

const NAME = 'nginx-proxy';
const LONG_NAME = 'photo-library-machine-learning-worker';

async function openWindow(page: Page) {
  await page.goto('/docker');
  await expect(page.getByText(NAME).first()).toBeVisible();
  const containers = generateDockerInventorySnapshot(new Date()).map((c) => (c.name === NAME ? { ...c, name: LONG_NAME } : c));
  await page.evaluate((payload) => {
    const { __mockMux } = window as unknown as { __mockMux: { emit: (topic: string, kind: string, payload: unknown) => void } };
    __mockMux.emit('inventory', 'data', payload);
  }, { type: 'init', containers });
  await page.getByText(LONG_NAME).first().tap();
  await page.getByRole('button', { name: 'Logs', exact: true }).first().tap();
  return page.getByRole('dialog');
}

// 288 px has the same room as a 360 px phone with the browser's text size at 125 %.
for (const [width, height] of [[288, 640], [320, 568], [375, 667], [390, 844], [430, 932], [667, 375], [863, 360]]) {
  test(`at ${width} x ${height}, every control of the container window fits beside the others`, async ({ page }) => {
    await page.routeWebSocket(/\/api\/docker-exec\//, (socket) => socket.send(JSON.stringify({ type: 'shell', name: 'bash' })));
    await page.setViewportSize({ width, height });
    const dialog = await openWindow(page);

    for (const tab of ['Logs', 'Terminal', 'History']) {
      await dialog.getByRole('button', { name: tab, exact: true }).tap();
      const parts = [
        dialog.getByText(LONG_NAME),
        dialog.getByTestId('container-state-chip'),
        ...['Start container', 'Stop container', 'Restart container', 'Close modal', 'Logs', 'Terminal', 'History']
          .map((name) => dialog.getByRole('button', { name, exact: true })),
      ];
      if (tab !== 'History') parts.push(dialog.getByRole('button', { name: 'Toggle word wrap' }));
      if (tab === 'Terminal') {
        const shell = dialog.getByRole('combobox', { name: 'Shell' });
        await expect(shell).toHaveText('auto (bash)');
        parts.push(shell);
      }

      const boxes = [];
      for (const part of parts) {
        await expect(part).toBeInViewport({ ratio: 1 });
        const box = (await part.boundingBox())!;
        for (const other of boxes) {
          const apart = box.x >= other.x + other.width || other.x >= box.x + box.width
            || box.y >= other.y + other.height || other.y >= box.y + box.height;
          expect(apart, `${String(part)} covers another part on the ${tab} tab`).toBe(true);
        }
        boxes.push(box);
      }
      expect(boxes[0].width, 'the name is long enough to recognize').toBeGreaterThan(50);
    }

    await dialog.getByRole('button', { name: 'Close modal' }).tap();
    await expect(dialog).toHaveCount(0);
  });
}
