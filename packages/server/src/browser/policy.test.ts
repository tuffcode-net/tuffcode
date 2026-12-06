import { DEFAULT_BROWSER_SETTINGS, type BrowserSettings, type PermissionMode } from '@tuffcode/contracts';
import { BROWSER_APPROVAL_TTL_MS, isPrivateHost, originOf } from '@tuffcode/shared';
import { describe, expect, it } from 'vitest';
import {
  activeBrowserApprovals,
  decideBrowserOrigin,
  hasActiveApproval,
  pruneApprovals,
  rememberApproval,
  revokeApproval,
} from './policy';

const NOW = Date.parse('2026-11-29T10:00:00.000Z');
const MODES: PermissionMode[] = ['read-only', 'ask', 'accept-edits', 'full-auto'];

function settings(overrides: Partial<BrowserSettings> = {}): BrowserSettings {
  return { ...DEFAULT_BROWSER_SETTINGS, ...overrides };
}

function approval(origin: string, expiresAt: string) {
  return { origin, approvedAt: new Date(NOW).toISOString(), expiresAt };
}

const publicLookup = async () => ['93.184.216.34'];
const lanLookup = async () => ['192.168.1.10'];

describe('origin primitives', () => {
  it('normalizes http(s) origins and refuses other schemes', () => {
    expect(originOf('HTTPS://Example.COM:443/path?q=1')).toBe('https://example.com');
    expect(originOf('http://localhost:5173/')).toBe('http://localhost:5173');
    expect(originOf('mailto:dev@example.com')).toBeNull();
    expect(originOf('file:///etc/passwd')).toBeNull();
    expect(originOf('not a url')).toBeNull();
  });

  it('classifies loopback, RFC1918, link-local and LAN names as private', () => {
    for (const host of [
      'localhost',
      'app.localhost',
      'printer.local',
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.20',
      '169.254.10.10',
      '::1',
      '[::1]',
      'devbox',
    ]) {
      expect(isPrivateHost(host), host).toBe(true);
    }
    for (const host of ['example.com', '8.8.8.8', '172.32.0.1', '203.0.113.10']) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });
});

describe('decideBrowserOrigin', () => {
  it('allows a public origin in every mode', async () => {
    for (const mode of MODES) {
      await expect(
        decideBrowserOrigin({
          url: 'https://example.com/docs',
          mode,
          userInitiated: false,
          settings: settings(),
          resolve: publicLookup,
        }),
      ).resolves.toBe('allow');
    }
  });

  it('allows a private origin in full-auto and asks in every other mode except read-only', async () => {
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'full-auto',
        userInitiated: false,
        settings: settings(),
        resolve: publicLookup,
      }),
    ).resolves.toBe('allow');
    for (const mode of ['ask', 'accept-edits'] as const) {
      await expect(
        decideBrowserOrigin({
          url: 'http://localhost:5173',
          mode,
          userInitiated: false,
          settings: settings(),
          resolve: publicLookup,
        }),
      ).resolves.toBe('approve');
    }
    await expect(
      decideBrowserOrigin({
        url: 'http://192.168.1.20:8080',
        mode: 'read-only',
        userInitiated: false,
        settings: settings(),
        resolve: publicLookup,
      }),
    ).resolves.toBe('deny');
  });

  it('treats a public name that resolves into the LAN as private', async () => {
    await expect(
      decideBrowserOrigin({
        url: 'http://lan.example.com',
        mode: 'ask',
        userInitiated: false,
        settings: settings(),
        resolve: lanLookup,
      }),
    ).resolves.toBe('approve');
    await expect(
      decideBrowserOrigin({
        url: 'http://lan.example.com',
        mode: 'ask',
        userInitiated: false,
        settings: settings(),
        resolve: publicLookup,
      }),
    ).resolves.toBe('allow');
    await expect(
      decideBrowserOrigin({
        url: 'http://lan.example.com',
        mode: 'ask',
        userInitiated: false,
        settings: settings(),
        resolve: async () => {
          throw new Error('resolver down');
        },
      }),
    ).resolves.toBe('approve');
  });

  it('lets the user typed origin through, and only that origin', async () => {
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'full-auto',
        userInitiated: true,
        settings: settings(),
        resolve: publicLookup,
      }),
    ).resolves.toBe('allow');
    // In a mode that still asks, a private origin the user did not type asks.
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:8080',
        mode: 'ask',
        userInitiated: false,
        settings: settings(),
        resolve: publicLookup,
      }),
    ).resolves.toBe('approve');
  });

  it('honours the deny list first and the allow list second', async () => {
    const denied = settings({ deniedOrigins: ['http://localhost:5173'] });
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'full-auto',
        userInitiated: true,
        settings: denied,
        resolve: publicLookup,
      }),
    ).resolves.toBe('deny');

    const both = settings({
      allowedOrigins: ['http://localhost:5173'],
      deniedOrigins: ['http://localhost:5173'],
    });
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'read-only',
        userInitiated: false,
        settings: both,
        resolve: publicLookup,
      }),
    ).resolves.toBe('deny');

    const allowed = settings({ allowedOrigins: ['http://localhost:5173'] });
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'read-only',
        userInitiated: false,
        settings: allowed,
        resolve: publicLookup,
      }),
    ).resolves.toBe('allow');
  });

  it('uses a live remembered approval and ignores an expired one', async () => {
    const live = settings({
      approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())],
    });
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'ask',
        userInitiated: false,
        settings: live,
        now: NOW,
        resolve: publicLookup,
      }),
    ).resolves.toBe('allow');

    const expired = settings({
      approvals: [approval('http://localhost:5173', new Date(NOW).toISOString())],
    });
    await expect(
      decideBrowserOrigin({
        url: 'http://localhost:5173',
        mode: 'ask',
        userInitiated: false,
        settings: expired,
        now: NOW,
        resolve: publicLookup,
      }),
    ).resolves.toBe('approve');
  });

  it('refuses non-http schemes before any list is consulted', async () => {
    await expect(
      decideBrowserOrigin({
        url: 'mailto:dev@example.com',
        mode: 'full-auto',
        userInitiated: true,
        settings: settings({ allowedOrigins: ['mailto:dev@example.com'] }),
        resolve: publicLookup,
      }),
    ).resolves.toBe('deny');
  });
});

describe('remembered approvals', () => {
  it('remembers an origin for the default TTL and refreshes it in place', () => {
    const first = rememberApproval(settings(), 'http://localhost:5173', NOW);
    expect(first.approvals).toHaveLength(1);
    expect(first.approvals[0]?.expiresAt).toBe(
      new Date(NOW + BROWSER_APPROVAL_TTL_MS).toISOString(),
    );

    const refreshed = rememberApproval(first, 'http://localhost:5173', NOW + 1_000);
    expect(refreshed.approvals).toHaveLength(1);
    expect(refreshed.approvals[0]?.approvedAt).toBe(new Date(NOW + 1_000).toISOString());
  });

  it('drops expired entries when remembering and when pruning', () => {
    const stale = settings({
      approvals: [approval('http://10.0.0.5', new Date(NOW - 1).toISOString())],
    });
    const remembered = rememberApproval(stale, 'http://localhost:5173', NOW);
    expect(remembered.approvals.map((entry) => entry.origin)).toEqual(['http://localhost:5173']);

    const pruned = pruneApprovals(stale, NOW);
    expect(pruned.approvals).toEqual([]);
    const empty = settings();
    expect(pruneApprovals(empty, NOW)).toBe(empty);
  });

  it('lists live approvals soonest first, checks one origin, and revokes', () => {
    const live = settings({
      approvals: [
        approval('http://10.0.0.5', new Date(NOW + 120_000).toISOString()),
        approval('http://localhost:5173', new Date(NOW + 60_000).toISOString()),
        approval('http://192.168.1.2', new Date(NOW - 1).toISOString()),
      ],
    });
    expect(activeBrowserApprovals(live, NOW).map((entry) => entry.origin)).toEqual([
      'http://localhost:5173',
      'http://10.0.0.5',
    ]);
    expect(hasActiveApproval(live, 'http://localhost:5173', NOW)).toBe(true);
    expect(hasActiveApproval(live, 'http://192.168.1.2', NOW)).toBe(false);

    const revoked = revokeApproval(live, 'http://localhost:5173');
    expect(revoked.approvals.map((entry) => entry.origin)).toEqual([
      'http://10.0.0.5',
      'http://192.168.1.2',
    ]);
    expect(revokeApproval(revoked, 'http://nowhere')).toBe(revoked);
  });
});
