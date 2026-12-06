import { describe, expect, it, vi } from 'vitest';
import { browserNavigationDecision } from './browser-view';
import type { BrowserPolicyState } from './bridge';

vi.mock('electron', () => ({ WebContentsView: vi.fn() }));

const NOW = Date.parse('2026-11-29T10:00:00.000Z');
const publicLookup = async () => ['93.184.216.34'];
const lanLookup = async () => ['192.168.1.10'];

function policy(overrides: Partial<BrowserPolicyState> = {}): BrowserPolicyState {
  return { allowedOrigins: [], deniedOrigins: [], approvals: [], ...overrides };
}

function approval(origin: string, expiresAt: string) {
  return { origin, expiresAt };
}

describe('browserNavigationDecision', () => {
  it('allows public origins and refuses non-http schemes', async () => {
    await expect(
      browserNavigationDecision('https://example.com/docs', policy(), publicLookup, NOW),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision('mailto:dev@example.com', policy(), publicLookup, NOW),
    ).resolves.toBe('deny');
    await expect(
      browserNavigationDecision('file:///etc/passwd', policy(), publicLookup, NOW),
    ).resolves.toBe('deny');
  });

  it('needs approval for loopback, RFC1918 and link-local origins', async () => {
    for (const url of [
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://10.1.2.3/',
      'http://192.168.1.20:8080/',
      'http://169.254.10.10/',
      'http://[::1]:4310/',
    ]) {
      await expect(browserNavigationDecision(url, policy(), publicLookup, NOW), url).resolves.toBe(
        'approve',
      );
    }
  });

  it('treats a public name that resolves into the LAN as private', async () => {
    await expect(
      browserNavigationDecision('http://lan.example.com/', policy(), lanLookup, NOW),
    ).resolves.toBe('approve');
    await expect(
      browserNavigationDecision('http://lan.example.com/', policy(), publicLookup, NOW),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://lan.example.com/',
        policy(),
        async () => {
          throw new Error('resolver down');
        },
        NOW,
      ),
    ).resolves.toBe('approve');
  });

  it('lets full auto through a private origin without approval', async () => {
    for (const url of [
      'http://localhost:5173',
      'http://192.168.1.20:8080/',
      'http://[::1]:4310/',
    ]) {
      await expect(
        browserNavigationDecision(url, policy(), publicLookup, NOW, 'full-auto'),
        url,
      ).resolves.toBe('allow');
    }
    // A public name that resolves into the LAN is still private, but full auto allows it.
    await expect(
      browserNavigationDecision('http://lan.example.com/', policy(), lanLookup, NOW, 'full-auto'),
    ).resolves.toBe('allow');
    // The deny list still wins over full auto.
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ deniedOrigins: ['http://localhost:5173'] }),
        publicLookup,
        NOW,
        'full-auto',
      ),
    ).resolves.toBe('deny');
  });

  it('lets the allow list through and the deny list wins over it', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ allowedOrigins: ['http://localhost:5173'] }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({
          allowedOrigins: ['http://localhost:5173'],
          deniedOrigins: ['http://localhost:5173'],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('deny');
  });

  it('honours a live remembered approval and ignores an expired one', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({
          approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('allow');
    await expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ approvals: [approval('http://localhost:5173', new Date(NOW).toISOString())] }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('approve');
  });

  it('matches the exact origin, so another port still needs approval', async () => {
    await expect(
      browserNavigationDecision(
        'http://localhost:8080',
        policy({
          approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())],
        }),
        publicLookup,
        NOW,
      ),
    ).resolves.toBe('approve');
  });
});
