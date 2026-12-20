import { createServer } from 'node:net';
import { expect, test } from './fixtures';
import { openSettingsSection } from './helpers';

/** A loopback port the app can bind its remote listener on without racing 4310. */
async function freePort(): Promise<number> {
  const server = createServer();
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  if (port === 0) throw new Error('the probe listener reported no port');
  return port;
}

/** "Expires in 4:59. The code works once." to seconds, so two samples compare as numbers. */
function countdownSeconds(text: string): number {
  const match = /Expires in (\d+):(\d\d)/.exec(text);
  if (match === null) throw new Error('the card did not render a countdown: ' + text);
  return Number(match[1]) * 60 + Number(match[2]);
}

test('the pairing countdown ticks once per second while the code is live', async ({
  session,
  rpc,
}) => {
  const { page } = session;

  // The server refuses to issue a code unless remote access is on and an address a
  // phone can reach is configured. A public URL avoids a loopback base, and a probed
  // port keeps the second listener off 4310 where another suite may be running.
  await rpc.request('settings.set', {
    patch: {
      remote: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: await freePort(),
        publicUrl: 'http://192.168.1.20:4310',
        allowedOrigins: [],
        allowInsecureLan: false,
      },
    },
  });

  await openSettingsSection(page, 'Remote access');
  await page.getByRole('button', { name: 'Pair on this network' }).click();

  const countdown = page.getByTestId('pairing-countdown');
  await expect(countdown).toBeVisible();

  // Three samples instead of one comparison: a busy runner can drop a tick, and the
  // one second interval still has to show strictly less time on every later sample.
  const samples: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    samples.push(countdownSeconds(await countdown.innerText()));
    if (index < 2) await page.waitForTimeout(1_100);
  }

  expect(samples[1]).toBeLessThan(samples[0]!);
  expect(samples[2]).toBeLessThan(samples[1]!);
});

test('one click on Pair on this network enables remote access and shows the QR', async ({
  session,
  rpc,
}) => {
  const { page } = session;

  // Factory defaults: enabled false, bind 127.0.0.1, no publicUrl. A fake LAN publicUrl
  // keeps the code issuance deterministic on hosts without an RFC1918 interface.
  await rpc.request('settings.set', {
    patch: {
      remote: {
        enabled: false,
        bindHost: '127.0.0.1',
        port: 4310,
        publicUrl: 'http://192.168.1.20:4310',
        allowedOrigins: [],
        allowInsecureLan: false,
      },
    },
  });

  await openSettingsSection(page, 'Remote access');
  await page.getByRole('button', { name: 'Pair on this network' }).click();
  await expect(page.getByTestId('remote-listen-line')).toContainText('plain HTTP');
  await expect(page.getByTestId('pairing-countdown')).toBeVisible();
  // The click persisted the settings: the enable checkbox is checked and the draft is clean.
  await expect(page.getByRole('checkbox').first()).toBeChecked();
});

test('the tunnel consent appears before the first exposure and is remembered', async ({
  session,
  rpc,
}) => {
  const { page } = session;

  // Factory defaults with the consent never accepted, so the first click has to ask.
  // The run is hermetic: OPENTUNNEL_API points at an unused loopback port, so the relay
  // fails fast and no test traffic reaches the real relay.
  await rpc.request('settings.set', {
    patch: {
      remote: {
        enabled: false,
        bindHost: '127.0.0.1',
        port: 4310,
        publicUrl: '',
        allowedOrigins: [],
        allowInsecureLan: false,
        tunnelConsent: false,
      },
    },
  });

  await openSettingsSection(page, 'Remote access');
  await page.getByRole('button', { name: 'Pair device' }).click();
  await expect(page.getByTestId('tunnel-consent')).toBeVisible();

  // Cancel leaves everything off: the enable checkbox stays unchecked.
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('tunnel-consent')).toBeHidden();
  await expect(page.getByRole('checkbox').first()).not.toBeChecked();

  // The second click asks again, and accepting continues in the same gesture.
  await page.getByRole('button', { name: 'Pair device' }).click();
  await expect(page.getByTestId('tunnel-consent')).toBeVisible();
  await page.getByRole('button', { name: 'Expose to the internet' }).click();
  await expect(page.getByTestId('tunnel-consent')).toBeHidden();
  // The click persisted the consent and enabled remote access.
  await expect(page.getByRole('checkbox').first()).toBeChecked();

  // The setup line shows while the relay connects; against the unreachable relay the
  // explicit failure text renders and the setup line gives way to it.
  await expect(page.getByTestId('tunnel-setup').or(page.getByTestId('tunnel-error'))).toBeVisible();
  await expect(page.getByTestId('tunnel-error')).toContainText(
    'The relay could not be reached',
    { timeout: 15_000 },
  );
});
