import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bundleKey, bundleShape, decodeBundle, encodeBundle } from './bundle.js';
import { hostKeyDecision, hostKeyFingerprint } from './host-key.js';

describe('host key fingerprint', () => {
  it('produces the OpenSSH display form: SHA256 plus unpadded base64url', () => {
    const key = Buffer.from('fake-host-key-bytes');
    const fingerprint = hostKeyFingerprint(key);
    expect(fingerprint.startsWith('SHA256:')).toBe(true);
    const rest = fingerprint.slice('SHA256:'.length);
    expect(rest).not.toMatch(/[+/=]/);
    const digest = createHash('sha256').update(key).digest();
    const expected = digest
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(fingerprint).toBe(`SHA256:${expected}`);
  });

  it('gives different keys different fingerprints', () => {
    expect(hostKeyFingerprint(Buffer.from('a'))).not.toBe(hostKeyFingerprint(Buffer.from('b')));
  });
});

describe('host key decision', () => {
  it('records on first use, accepts an equal fingerprint, refuses a changed one', () => {
    expect(hostKeyDecision(undefined, 'SHA256:one')).toBe('record');
    expect(hostKeyDecision('SHA256:one', 'SHA256:one')).toBe('accept');
    expect(hostKeyDecision('SHA256:one', 'SHA256:two')).toBe('refuse');
    expect(hostKeyDecision('', 'SHA256:one')).toBe('record');
  });
});

describe('ssh secret bundle', () => {
  it('round-trips the bundle through the key and the stored form', () => {
    const key = bundleKey('mach_1');
    expect(key).toBe('ssh:mach_1');
    const raw = encodeBundle({ password: 'hunter2', passphrase: 'phrase' });
    expect(decodeBundle(raw)).toEqual({ password: 'hunter2', passphrase: 'phrase' });
  });

  it('reads a missing or malformed bundle as no bundle', () => {
    expect(decodeBundle(null)).toEqual({});
    expect(decodeBundle(undefined)).toEqual({});
    expect(decodeBundle('')).toEqual({});
    expect(decodeBundle('not json')).toEqual({});
    expect(decodeBundle('[1,2]')).toEqual({});
  });

  it('drops empty strings from the stored bundle', () => {
    expect(decodeBundle(encodeBundle({ password: '', keyText: 'key' }))).toEqual({
      keyText: 'key',
    });
  });

  it('reports only the presence of the credential, never its value', () => {
    const shape = bundleShape({ password: 'hunter2', keyText: 'key' });
    expect(shape).toEqual({ hasPassword: true, hasKeyText: true });
    expect(bundleShape({})).toEqual({ hasPassword: false, hasKeyText: false });
    const encoded = encodeBundle({ password: 'hunter2' });
    expect(JSON.stringify(bundleShape(decodeBundle(encoded)))).not.toContain('hunter2');
  });
});
