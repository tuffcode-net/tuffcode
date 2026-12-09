import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './fixtures';
import {
  addMockProvider,
  addProjectThroughUi,
  createThreadThroughSidebar,
  expectAssistantText,
  openDock,
  seedDefaultModel,
  sendMessage,
  setPermissionMode,
} from './helpers';

/**
 * The lease is server state. While the user owns the page, an agent click is refused
 * with a message instead of acting underneath them; releasing restores it. Own XDG
 * dirs, a local page, no network, no shared fixture edit.
 */
let xdgRoot = '';
let savedDataHome: string | undefined;
let savedConfigHome: string | undefined;

test.beforeAll(() => {
  xdgRoot = mkdtempSync(join(tmpdir(), 'tuffcode-browser-takeover-xdg-'));
  savedDataHome = process.env['XDG_DATA_HOME'];
  savedConfigHome = process.env['XDG_CONFIG_HOME'];
  process.env['XDG_DATA_HOME'] = join(xdgRoot, 'data');
  process.env['XDG_CONFIG_HOME'] = join(xdgRoot, 'config');
  mkdirSync(join(xdgRoot, 'data'), { recursive: true });
  mkdirSync(join(xdgRoot, 'config'), { recursive: true });
});

test.afterAll(() => {
  if (savedDataHome === undefined) delete process.env['XDG_DATA_HOME'];
  else process.env['XDG_DATA_HOME'] = savedDataHome;
  if (savedConfigHome === undefined) delete process.env['XDG_CONFIG_HOME'];
  else process.env['XDG_CONFIG_HOME'] = savedConfigHome;
  rmSync(xdgRoot, { recursive: true, force: true });
});

test('refuses agent clicks while the user owns the page and restores them on release', async ({
  session,
  workspace,
  mock,
  rpc,
}) => {
  test.setTimeout(300_000);
  const { page } = session;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      '<!doctype html><html><head><title>Lease</title></head><body><a href="#">More</a></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  process.env['TUFFCODE_E2E_FORM_URL'] = `http://127.0.0.1:${port}/lease`;
  mkdirSync('.local/proof', { recursive: true });
  try {
    await addProjectThroughUi(session, workspace);
    await addMockProvider(page, mock);
    await seedDefaultModel(rpc);
    await createThreadThroughSidebar(page);
    await setPermissionMode(page, 'Full auto');
    await openDock(page, 'browser');

    await sendMessage(page, 'browser-takeover-prepare');
    // The lease page is loopback, so the origin card gates it even in full auto. Answering
    // the card is what loads the page the agent then snapshots.
    await expect(page.getByTestId('browser-approval')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('browser-approval-remember').click();
    await expectAssistantText(page, 'Prepared.');
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            // The preload surface is typed in the renderer, not in the e2e project.
            const holder = window as unknown as {
              tuffcode?: { browserView?: { getState(): Promise<{ pageUrl: string } | null> } };
            };
            const state = await holder.tuffcode?.browserView?.getState();
            return state?.pageUrl ?? '';
          }),
        { timeout: 30_000 },
      )
      .toContain('/lease');

    const events = async (): Promise<string> => {
      const threads = (await rpc.request('threads.list', {})) as { id: string }[];
      const threadId = threads[0]?.id;
      if (threadId === undefined) return '';
      return JSON.stringify(await rpc.request('threads.events', { id: threadId }));
    };

    // The user takes the page; the agent's click is refused with the lease message.
    await page.getByTestId('browser-takeover').click();
    await expect(page.getByTestId('browser-taken-over')).toBeVisible();

    // A renderer reload loses the event, so the pane must read the lease on mount.
    await page.reload();
    await expect(page.getByTestId('app-shell')).toBeVisible();
    await openDock(page, 'browser');
    await expect(page.getByTestId('browser-taken-over')).toBeVisible();

    await sendMessage(page, 'browser-takeover-click');
    await expectAssistantText(page, 'Clicked.');
    await expect.poll(events, { timeout: 30_000 }).toContain('taken over');
    await page.screenshot({ path: '.local/proof/browser-takeover.png' });

    // Releasing restores the agent's ability to act on the same ref.
    await page.getByTestId('browser-takeover').click();
    await expect(page.getByTestId('browser-taken-over')).toHaveCount(0);
    await sendMessage(page, 'browser-takeover-after');
    await expectAssistantText(page, 'Clicked after release.');
    await expect.poll(events, { timeout: 30_000 }).toContain('browser click @e1 link: More');
  } finally {
    delete process.env['TUFFCODE_E2E_FORM_URL'];
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
