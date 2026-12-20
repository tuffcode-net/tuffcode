/**
 * POSIX path helpers for remote tool paths. A remote project's paths belong to the
 * machine that executes, so `node:path` helpers (win32-flavoured on Windows hosts) are
 * never applied to them.
 */

/** Joins a base and a relative fragment with forward slashes, whatever the host is. */
export function posixJoin(base: string, fragment: string): string {
  const trimmed = fragment.replace(/\/+$/, '');
  if (trimmed.length === 0) return base.replace(/\/+$/, '') || '/';
  if (trimmed.startsWith('/')) return normalized(trimmed);
  const flatBase = base.replace(/\/+$/, '');
  return normalized(flatBase.length === 0 ? `/${trimmed}` : `${flatBase}/${trimmed}`);
}

/**
 * Resolves a tool path inside a remote base, refusing a fragment that escapes it.
 * Remote paths are POSIX and case sensitive; a `..` segment that leaves the base
 * refuses instead of resolving.
 */
export function posixResolveWithin(base: string, value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('path must be a non-empty string');
  }
  const trimmed = value.trim();
  const absolute = trimmed.startsWith('/') ? trimmed : posixJoin(base, trimmed);
  const stack: string[] = [];
  for (const segment of absolute.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) throw new Error('path escapes the remote directory');
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  const resolved = `/${stack.join('/')}`;
  const flatBase = base.replace(/\/+$/, '');
  const resolvedNoTrailing = resolved.replace(/\/+$/, '');
  if (resolvedNoTrailing !== flatBase && !resolvedNoTrailing.startsWith(`${flatBase}/`)) {
    throw new Error('path escapes the remote directory');
  }
  return resolvedNoTrailing === '' ? '/' : resolvedNoTrailing;
}

/** The last segment of a POSIX path, or null for a root. */
export function posixBasename(path: string): string | null {
  const parts = path.split('/').filter((part) => part.length > 0);
  const last = parts[parts.length - 1];
  return last === undefined ? null : last;
}

/** The path relative to a base, for a remote display label. */
export function posixRelative(base: string, target: string): string {
  const flatBase = base.replace(/\/+$/, '');
  const flatTarget = target.replace(/\/+$/, '');
  if (flatTarget === flatBase) return '.';
  if (flatTarget.startsWith(`${flatBase}/`)) return flatTarget.slice(flatBase.length + 1);
  return flatTarget;
}

function normalized(value: string): string {
  const stack: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return `/${stack.join('/')}`;
}
