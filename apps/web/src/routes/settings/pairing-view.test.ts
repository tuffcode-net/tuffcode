import type { PairCreateResult } from '@tuffcode/contracts';
import { DEFAULT_REMOTE_SETTINGS } from '@tuffcode/contracts';
import jsQR from 'jsqr';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PairingCard } from './pairing-card';
import {
  formatPairingCountdown,
  livePairing,
  oneClickPairingSettings,
  PAIRING_CREATE_LIMIT,
  PAIRING_SAVE_FIRST_MESSAGE,
  pairingBudgetAfterCreate,
  pairingCreateWaitMs,
  pairingErrorMessage,
  pairingListenLine,
  RemoteRequestError,
} from './pairing-view';

const START = Date.UTC(2026, 10, 29, 12, 0, 0);

function pairing(overrides: Partial<PairCreateResult> = {}): PairCreateResult {
  return {
    code: 'ABCD2345',
    url: 'http://192.168.1.20:4310/pair?code=ABCD2345',
    expiresAt: new Date(START + 5 * 60_000).toISOString(),
    ...overrides,
  };
}

interface RenderedQr {
  size: number;
  path: string;
  modules: boolean[][];
}

/** Reads the symbol the card actually emitted: its viewBox size and its single path. */
function renderedQr(html: string): RenderedQr {
  const viewBox = /viewBox="0 0 (\d+) (\d+)"/.exec(html);
  const path = /<path d="([^"]+)"/.exec(html);
  if (viewBox === null || path === null) throw new Error('the card rendered no QR');
  const size = Number(viewBox[1]);
  const modules = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  for (const run of path[1]!.matchAll(/M(\d+) (\d+)h(\d+)v1H(\d+)z/g)) {
    const x = Number(run[1]);
    const y = Number(run[2]);
    const width = Number(run[3]);
    for (let offset = 0; offset < width; offset += 1) modules[y]![x + offset] = true;
  }
  return { size, path: path[1]!, modules };
}

/** Rasterizes that emitted matrix and lets an independent decoder read the payload. */
function decodeRendered(html: string): string | null {
  const { size, modules } = renderedQr(html);
  const scale = 4;
  const width = size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (modules[y]?.[x] !== true) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = ((y * scale + dy) * width + x * scale + dx) * 4;
          pixels[offset] = 0;
          pixels[offset + 1] = 0;
          pixels[offset + 2] = 0;
          pixels[offset + 3] = 255;
        }
      }
    }
  }
  return jsQR(pixels, width, width)?.data ?? null;
}

function cardHtml(pairingValue: PairCreateResult | null, now: number): string {
  return renderToStaticMarkup(
    createElement(PairingCard, {
      pairing: pairingValue,
      now,
      busy: false,
      refreshWaitMs: 0,
      onRefresh: () => {},
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('PairingCard QR', () => {
  it('encodes the absolute pairing URL in the rendered card', () => {
    const created = pairing();
    const html = cardHtml(created, START);

    const decoded = decodeRendered(html);

    expect(decoded).toBe(created.url);
    expect(decoded).not.toBe(created.code);
    expect(decoded).toContain('/pair?code=');
  });

  it('keeps a quiet zone, sizes from the matrix, and changes the symbol with the code', () => {
    const created = pairing();
    const html = cardHtml(created, START);
    const first = renderedQr(html);
    const secondPairing = pairing({
      code: 'WXYZ6789',
      url: 'http://192.168.1.20:4310/pair?code=WXYZ6789',
    });
    const secondHtml = cardHtml(secondPairing, START);
    const second = renderedQr(secondHtml);

    expect(first.modules[0]?.every((dark) => !dark)).toBe(true);
    expect(first.modules[first.size - 1]?.every((dark) => !dark)).toBe(true);
    expect(first.path).not.toBe(second.path);
    expect(html).toContain(`width="${first.size * 4}"`);
    expect(html).toContain(`height="${first.size * 4}"`);
    expect(decodeRendered(secondHtml)).toBe(secondPairing.url);
  });

  it('falls back to text when the address cannot fit a QR symbol', () => {
    const longUrl = `http://192.168.1.20:4310/pair?code=${'A'.repeat(3_000)}`;
    const created = pairing({ url: longUrl });

    const html = cardHtml(created, START);

    expect(html).not.toContain('<svg');
    expect(html).not.toContain('Pairing QR code');
    expect(html).toContain(longUrl);
    expect(html).toContain(created.code);
    expect(html).toContain('too long to show as a QR code');
    expect(html).toContain('Copy link');
  });
});

describe('pairing lifetime', () => {
  it('clears the state at expiry under fake timers and renders no code', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(START));
    const created = pairing({ expiresAt: new Date(Date.now() + 5_000).toISOString() });
    let state: PairCreateResult | null = created;
    const timer = setInterval(() => {
      state = livePairing(state, Date.now());
    }, 1_000);

    vi.advanceTimersByTime(4_000);
    expect(state).not.toBeNull();
    expect(cardHtml(state, Date.now())).toContain(created.code);

    vi.advanceTimersByTime(1_000);
    clearInterval(timer);
    expect(state).toBeNull();
    const html = cardHtml(state, Date.now());
    expect(html).toBe('');
    expect(html).not.toContain(created.code);
    expect(html).not.toContain(created.url);
  });

  it('renders no code once expiresAt has passed, even before the state clears', () => {
    const created = pairing();
    const expiresAt = Date.parse(created.expiresAt);

    expect(cardHtml(created, expiresAt - 1)).toContain(created.code);
    expect(cardHtml(created, expiresAt)).toBe('');
  });

  it('counts down in minutes and seconds', () => {
    expect(formatPairingCountdown(5 * 60_000)).toBe('5:00');
    expect(formatPairingCountdown(61_000)).toBe('1:01');
    expect(formatPairingCountdown(1)).toBe('0:01');
    expect(formatPairingCountdown(0)).toBe('0:00');
    expect(cardHtml(pairing(), START)).toContain('Expires in 5:00');
  });
});

describe('pairing refresh', () => {
  it('replaces the previous code and its QR', () => {
    const first = pairing();
    const second = pairing({
      code: 'WXYZ6789',
      url: 'http://192.168.1.20:4310/pair?code=WXYZ6789',
      expiresAt: new Date(START + 10 * 60_000).toISOString(),
    });

    const before = cardHtml(first, START);
    const after = cardHtml(second, START);

    expect(before).toContain(first.code);
    expect(before).not.toContain(second.code);
    expect(after).toContain(second.code);
    expect(after).not.toContain(first.code);
    expect(renderedQr(before).path).not.toBe(renderedQr(after).path);
  });

  it('holds the Refresh button until the fixed window frees a slot', () => {
    let budget = null;
    for (let index = 0; index < PAIRING_CREATE_LIMIT; index += 1) {
      budget = pairingBudgetAfterCreate(budget, START + index * 100);
    }

    expect(budget?.count).toBe(PAIRING_CREATE_LIMIT);
    expect(pairingCreateWaitMs(budget, START + 10_000)).toBe(50_000);
    expect(pairingCreateWaitMs(budget, START + 60_000)).toBe(0);
    expect(pairingBudgetAfterCreate(budget, START + 60_000)).toEqual({
      windowStart: START + 60_000,
      count: 1,
    });
  });
});

describe('pairingErrorMessage', () => {
  it('tells the user to save the settings when pairing is disabled', () => {
    const error = new RemoteRequestError(
      400,
      'remote-disabled',
      'Turn on remote access before creating a pairing link',
    );

    expect(pairingErrorMessage(error)).toBe(PAIRING_SAVE_FIRST_MESSAGE);
    expect(PAIRING_SAVE_FIRST_MESSAGE).toContain('Save');
  });

  it('names the rate limit instead of the raw status', () => {
    expect(pairingErrorMessage(new RemoteRequestError(429, 'rate-limited'))).toContain(
      'Too many pairing links',
    );
  });

  it('keeps the server message for other failures', () => {
    expect(
      pairingErrorMessage(new RemoteRequestError(400, 'no-public-url', 'no address is configured')),
    ).toBe('no address is configured');
    expect(pairingErrorMessage(new Error('offline'))).toBe('offline');
  });
});

describe('oneClickPairingSettings', () => {
  it('turns remote access on and moves the default loopback bind to the wildcard', () => {
    const next = oneClickPairingSettings(DEFAULT_REMOTE_SETTINGS);

    expect(next.enabled).toBe(true);
    expect(next.bindHost).toBe('0.0.0.0');
    expect(next.allowInsecureLan).toBe(true);
    expect(next.port).toBe(DEFAULT_REMOTE_SETTINGS.port);
    expect(next.allowedOrigins).toEqual(DEFAULT_REMOTE_SETTINGS.allowedOrigins);
  });

  it('keeps the existing allowInsecureLan value when an HTTPS publicUrl is configured', () => {
    const next = oneClickPairingSettings({
      ...DEFAULT_REMOTE_SETTINGS,
      publicUrl: 'https://my-machine.tailnet.ts.net',
      allowInsecureLan: false,
    });

    expect(next.enabled).toBe(true);
    expect(next.allowInsecureLan).toBe(false);
    expect(next.bindHost).toBe('0.0.0.0');
  });

  it('keeps a concrete LAN bind address as the user picked it', () => {
    const next = oneClickPairingSettings({
      ...DEFAULT_REMOTE_SETTINGS,
      bindHost: '192.168.1.20',
    });

    expect(next.enabled).toBe(true);
    expect(next.bindHost).toBe('192.168.1.20');
    expect(next.allowInsecureLan).toBe(true);
  });

  it('keeps a wildcard bind address as it already is', () => {
    const next = oneClickPairingSettings({
      ...DEFAULT_REMOTE_SETTINGS,
      bindHost: '0.0.0.0',
    });

    expect(next.bindHost).toBe('0.0.0.0');
  });

  it('is idempotent: applying it to its own output changes nothing', () => {
    const once = oneClickPairingSettings(DEFAULT_REMOTE_SETTINGS);
    const twice = oneClickPairingSettings(once);

    expect(twice).toEqual(once);
  });
});

describe('pairingListenLine', () => {
  it('returns null while remote access is off', () => {
    expect(pairingListenLine(DEFAULT_REMOTE_SETTINGS)).toBeNull();
  });

  it('warns about plain HTTP traffic with the default settings', () => {
    const line = pairingListenLine(oneClickPairingSettings(DEFAULT_REMOTE_SETTINGS));

    expect(line).toBe(
      'Remote access is on, listening on 0.0.0.0:4310.' +
        ' Phone traffic on this network is plain HTTP and is not encrypted.',
    );
  });

  it('keeps the HTTPS path free of the plain HTTP warning', () => {
    const line = pairingListenLine(
      oneClickPairingSettings({
        ...DEFAULT_REMOTE_SETTINGS,
        publicUrl: 'https://my-machine.tailnet.ts.net',
      }),
    );

    expect(line).toBe('Remote access is on, listening on 0.0.0.0:4310.');
  });
});
