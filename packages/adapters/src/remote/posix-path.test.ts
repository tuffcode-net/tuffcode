import { describe, expect, it } from 'vitest';
import { posixBasename, posixJoin, posixRelative, posixResolveWithin } from './posix-path.js';

describe('posix join', () => {
  it('joins with forward slashes on any host', () => {
    expect(posixJoin('/srv/app', 'src/index.ts')).toBe('/srv/app/src/index.ts');
    expect(posixJoin('/srv/app/', './file')).toBe('/srv/app/file');
    expect(posixJoin('/srv/app', '')).toBe('/srv/app');
  });

  it('accepts an absolute fragment and normalizes dot segments', () => {
    expect(posixJoin('/srv/app', '/etc/conf')).toBe('/etc/conf');
    expect(posixJoin('/srv/app', 'a/../b')).toBe('/srv/app/b');
  });
});

describe('posix resolve within', () => {
  it('resolves a relative fragment inside the base', () => {
    expect(posixResolveWithin('/srv/app', 'src/index.ts')).toBe('/srv/app/src/index.ts');
    expect(posixResolveWithin('/srv/app', './package.json')).toBe('/srv/app/package.json');
    expect(posixResolveWithin('/srv/app', '/srv/app/src')).toBe('/srv/app/src');
  });

  it('refuses a fragment that escapes the base with dot segments', () => {
    expect(() => posixResolveWithin('/srv/app', '../outside')).toThrow();
    expect(() => posixResolveWithin('/srv/app', 'a/../../etc')).toThrow();
  });

  it('refuses an absolute path outside the base', () => {
    expect(() => posixResolveWithin('/srv/app', '/etc/passwd')).toThrow();
  });

  it('keeps case: POSIX is case sensitive', () => {
    expect(posixResolveWithin('/srv/App', 'readme.md')).toBe('/srv/App/readme.md');
    expect(() => posixResolveWithin('/srv/app', '/SRV/app/x')).toThrow();
  });
});

describe('posix basename and relative', () => {
  it('returns the last segment, or null for a root', () => {
    expect(posixBasename('/srv/app')).toBe('app');
    expect(posixBasename('/srv/app/')).toBe('app');
    expect(posixBasename('/')).toBeNull();
  });

  it('makes a display path relative to the base', () => {
    expect(posixRelative('/srv/app', '/srv/app/src/index.ts')).toBe('src/index.ts');
    expect(posixRelative('/srv/app', '/srv/app')).toBe('.');
    expect(posixRelative('/srv/app', '/srv/other')).toBe('/srv/other');
  });
});
