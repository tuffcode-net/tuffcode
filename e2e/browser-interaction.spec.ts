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

let xdgRoot = '';
let savedDataHome: string | undefined;
let savedConfigHome: string | undefined;

test.beforeAll(() => {
  xdgRoot = mkdtempSync(join(tmpdir(), 'tuffcode-browser-interaction-xdg-'));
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

/**
 * The whole interaction loop against one local form page, with no network:
 *
 * 1. an agent navigation into a private origin is refused with the approval reason, and
 *    the pane raises its private-address card (the origin rule is mode aware, so full
 *    auto does not skip it);
 * 2. allowing the origin lets the next turn load the page and snapshot it;
 * 3. a submit click asks on the thread approval card, and a denial leaves the page alive
 *    and unsubmitted;
 * 4. allowing it submits, and the page reports `__submitted`;
 * 5. a password field asks too, and a denial types nothing;
 * 6. a safe scroll needs no new card;
 * 7. `wait` resolves on the page it was given;
 * 8. allowing the password card types into the field for real;
 * 9. controls inside an iframe are not listed in the snapshot, so no ref ever
 *    names them and nothing inside the frame is acted on.
 */
test('walks the private-origin card, the submit approval and the page actions', async ({
  session,
  workspace,
  mock,
  rpc,
}) => {
  test.setTimeout(300_000);
  const { page, app } = session;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (request.url === '/frame') {
      response.end(
        `<!doctype html><html><head><title>Frames</title></head><body><h1>Frames</h1><iframe title="inner" srcdoc="<button onclick='window.__iframeClicked=true'>Pay</button>"></iframe></body></html>`,
      );
      return;
    }
    response.end(
      '<!doctype html><html><head><title>Form</title></head><body><form id="f"><button type="submit">Send</button><input type="password" aria-label="Password"></form><a href="#">More</a><script>document.getElementById("f").addEventListener("submit", function (event) { event.preventDefault(); window.__submitted = true; });</script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const formUrl = `http://127.0.0.1:${port}/form`;
  process.env['TUFFCODE_E2E_FORM_URL'] = formUrl;
  mkdirSync('.local/proof', { recursive: true });

  /** The page the agent drives, found by URL, so a missing page is a real failure. */
  const formContents = async (): Promise<{
    submitted: boolean;
    password: string;
    url: string;
  } | null> =>
    app.evaluate(async ({ webContents }, wanted) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => candidate.getURL().includes(wanted));
      if (contents === undefined) return null;
      const state = (await contents.executeJavaScript(
        '({ submitted: window.__submitted === true, password: (document.querySelector("input[type=password]") || {}).value || "", url: location.href })',
      )) as { submitted: boolean; password: string; url: string };
      return state;
    }, '/form');

  try {
    await addProjectThroughUi(session, workspace);
    await addMockProvider(page, mock);
    await seedDefaultModel(rpc);
    await createThreadThroughSidebar(page);
    await setPermissionMode(page, 'Full auto');
    await openDock(page, 'browser');

    // Turn 1: the agent navigates. A private origin still asks, so the pane shows the card.
    await sendMessage(page, 'browser-form-prepare');
    await expect(page.getByTestId('browser-approval')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('browser-approval')).toContainText('127.0.0.1');
    await expectAssistantText(page, 'Prepared.');
    expect(await formContents()).toBeNull();

    // Allowing the origin in the pane is what lets the page load; the next turn retries.
    await page.getByTestId('browser-approval-remember').click();
    await expect(page.getByTestId('browser-approval')).toHaveCount(0);
    await expect
      .poll(async () => (await formContents())?.url ?? '', { timeout: 30_000 })
      .toContain('/form');

    // Turn 2: a fresh snapshot, so the ref map describes the loaded page.
    await sendMessage(page, 'browser-form-snapshot');
    await expectAssistantText(page, 'Snapshotted.');
    expect((await formContents())?.submitted).toBe(false);

    // Turn 3: the submit click asks on the thread approval card even in full auto.
    await sendMessage(page, 'browser-form-submit');
    const approval = page.getByTestId('approval-card').last();
    await expect(approval).toBeVisible({ timeout: 30_000 });
    await expect(approval).toContainText('browser');
    await page.screenshot({ path: '.local/proof/browser-interaction.png' });

    await page.getByTestId('approval-deny').last().click();
    await expectAssistantText(page, 'Submitted.');
    // A denial is not a page death: the same page is still there and it did not submit.
    expect((await formContents())?.submitted).toBe(false);

    // Turn 4: allow it and the form submits.
    await sendMessage(page, 'browser-form-allow');
    const allowCard = page.getByTestId('approval-card').last();
    await expect(allowCard).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approval-allow').last().click();
    await expectAssistantText(page, 'Submitted again.');
    await expect
      .poll(async () => (await formContents())?.submitted ?? false, {
        timeout: 30_000,
      })
      .toBe(true);

    // Turn 5: a password field asks too, and a denial types nothing.
    await sendMessage(page, 'browser-form-password');
    await expect(page.getByTestId('approval-card').last()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approval-deny').last().click();
    await expectAssistantText(page, 'Typed.');
    expect((await formContents())?.password ?? '').toBe('');

    // Turn 6: a safe scroll in full auto runs without a new approval card.
    const cardsBefore = await page.getByTestId('approval-card').count();
    await sendMessage(page, 'browser-form-scroll');
    await expectAssistantText(page, 'Scrolled.');
    await expect(page.getByTestId('approval-card')).toHaveCount(cardsBefore);

    // Turn 7: a wait resolves against the page the agent is on.
    await sendMessage(page, 'browser-form-wait');
    await expectAssistantText(page, 'Waited.');

    // Turn 8: allowing the password card lets the type action run for real.
    await sendMessage(page, 'browser-form-type-allow');
    await expect(page.getByTestId('approval-card').last()).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('approval-allow').last().click();
    await expectAssistantText(page, 'Typed again.');
    await expect
      .poll(async () => (await formContents())?.password ?? '', { timeout: 30_000 })
      .toBe('hunter2');

    // Turn 9: the snapshot lists no ref for the button inside the iframe (the
    // protocol tree covers the main frame), so the mock reports it unseen and no
    // click is ever attempted inside the frame.
    await sendMessage(page, 'browser-form-frame');
    await expectAssistantText(page, 'Frame unseen.');
    const frameClicked = await app.evaluate(async ({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find((candidate) => candidate.getURL().includes('/frame'));
      if (contents === undefined) return null;
      return (await contents.executeJavaScript(
        "document.querySelector('iframe')?.contentWindow?.__iframeClicked === true",
      )) as boolean;
    });
    expect(frameClicked).toBe(false);
  } finally {
    delete process.env['TUFFCODE_E2E_FORM_URL'];
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
