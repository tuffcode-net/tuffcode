import { describe, expect, it } from 'vitest';
import {
  buildKillCommand,
  buildRemoteExecLine,
  parseRemoteOutput,
} from './pool.js';

describe('remote exec line', () => {
  it('wraps the command in a setsid session leader with the pid and exit markers', () => {
    const line = buildRemoteExecLine('ls -1');
    expect(line).toContain('setsid sh -c ');
    expect(line).toContain('echo "TUFFPID:$$"');
    expect(line).toContain('exec ls -1');
    expect(line.endsWith(`printf '\\nTUFFEXIT:%s' $?`)).toBe(true);
  });

  it('escapes single quotes in the command so it survives the inner sh -c', () => {
    const line = buildRemoteExecLine(`echo 'a b'`);
    expect(line).toContain(`'\\''`);
    expect(line).toContain('exec echo ');
    expect(line).toContain('a b');
  });

  it('prepends a cd into the working directory when one is given', () => {
    const line = buildRemoteExecLine('ls', '/srv/app');
    expect(line).toContain('cd ');
    expect(line).toContain('/srv/app');
    expect(line).toContain(' && ');
    expect(line).toContain('exec ls');
  });

  it('single-quotes a path fragment, including one with a quote', () => {
    const line = buildRemoteExecLine('ls', `/srv/o'brien`);
    expect(line).toContain('/srv/o');
    expect(line).toContain('brien');
    // The quote never survives raw inside the quoted fragment.
    expect(line).not.toContain(`/srv/o'brien`);
  });
});

describe('remote output parse', () => {
  it('strips the pid head line and the trailing exit marker', () => {
    const parsed = parseRemoteOutput(`TUFFPID:4242\nline one\nline two\nTUFFEXIT:0`);
    expect(parsed.pid).toBe(4242);
    expect(parsed.output).toBe('line one\nline two');
    expect(parsed.exitCode).toBe(0);
    expect(parsed.truncated).toBe(false);
  });

  it('reports a nonzero exit code', () => {
    const parsed = parseRemoteOutput(`TUFFPID:9\nboom\nTUFFEXIT:3`);
    expect(parsed.exitCode).toBe(3);
    expect(parsed.output).toBe('boom');
  });

  it('degrades a stream without the exit marker the same way a truncated read does', () => {
    const parsed = parseRemoteOutput(`TUFFPID:5\npartial output`);
    expect(parsed.pid).toBe(5);
    expect(parsed.output).toBe('partial output');
    expect(parsed.exitCode).toBeNull();
    expect(parsed.truncated).toBe(true);
  });

  it('tolerates a missing pid line', () => {
    const parsed = parseRemoteOutput(`plain output\nTUFFEXIT:1`);
    expect(parsed.pid).toBeNull();
    expect(parsed.output).toBe('plain output');
    expect(parsed.exitCode).toBe(1);
  });
});

describe('kill line', () => {
  it('targets the process group, not the parent', () => {
    expect(buildKillCommand(4242, 'TERM')).toBe('kill -TERM -- -4242');
    expect(buildKillCommand(4242, 'KILL')).toBe('kill -KILL -- -4242');
  });
});
