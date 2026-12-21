import type { RemoteMachineExecRequest, RemoteMachineExecResult } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { createToolSessionState, executeTool } from './tools.js';
import { remoteGrepFlags, remoteReadLine } from './remote-tools.js';

/**
 * A fake remote exec port: it records every command and answers from a canned table.
 * The tests prove which remote lines the tools compose and how outputs are parsed; no
 * live machine is involved.
 */
function fakePort(
  answer: (request: RemoteMachineExecRequest) => RemoteMachineExecResult,
  options: { writes?: { path: string; contentBase64: string }[]; commands?: string[] } = {},
): { port: import('@tuffcode/contracts').RemoteMachinePort; writes: { path: string; contentBase64: string }[]; commands: string[] } {
  const writes = options.writes ?? [];
  const commands = options.commands ?? [];
  return {
    port: {
      exec: async (request) => {
        commands.push(request.command);
        return answer(request);
      },
      write: async (request) => {
        writes.push({ path: request.path, contentBase64: request.contentBase64 });
      },
    },
    writes,
    commands,
  };
}

const MACH_ID = 'mach_abc';

function remoteCtx(cwd = '/srv/app') {
  return {
    turnId: 'turn_1',
    cwd,
    systemPrompt: 'test',
    permissionMode: 'full-auto' as const,
    model: 'test-model',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    remote: { machineId: MACH_ID, platform: 'linux' as const, label: 'vps one' },
  };
}

function baseDeps(deps: Record<string, unknown>) {
  return {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    resolveCommand: async () => null,
    env: {},
    ...deps,
  } as never;
}

function outcome(output: string, code = 0): RemoteMachineExecResult {
  return { output, code, timedOut: false, failedToRun: false, aborted: false };
}

describe('remote read tool', () => {
  it('runs the base64 read line, decodes it, and keys the read-set by the remote path', async () => {
    const bytes = Buffer.from('line one\nline two\n');
    const { port, commands } = fakePort(() => outcome(bytes.toString('base64')));
    const ctx = remoteCtx();
    const state = createToolSessionState();
    const result = await executeTool('read', { path: 'src/index.ts' }, ctx, state, baseDeps({ remoteExec: port }));
    expect(result.isError).toBe(false);
    expect(commands[0]).toBe(remoteReadLine('/srv/app/src/index.ts'));
    expect(commands[0]).toContain(`base64 '/srv/app/src/index.ts'`);
    expect(result.output).toContain('1: line one');
    expect(result.output).toContain('2: line two');
    expect(state.readSet.get('/srv/app/src/index.ts')).toBe(
      require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
    );
  });

  it('refuses to lowercase the remote read-set key', async () => {
    const bytes = Buffer.from('x');
    const { port } = fakePort(() => outcome(bytes.toString('base64')));
    const state = createToolSessionState();
    await executeTool('read', { path: 'ReadMe.md' }, remoteCtx(), state, baseDeps({ remoteExec: port }));
    expect(state.readSet.has('/srv/app/ReadMe.md')).toBe(true);
    expect(state.readSet.has('/srv/app/readme.md')).toBe(false);
  });

  it('lists a directory through the remote line', async () => {
    const { port } = fakePort(() => outcome('TUFFDIR\nsrc\npackage.json\n'));
    const result = await executeTool(
      'read',
      { path: 'src' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('is a directory (2 entries)');
    expect(result.output).toContain('src');
    expect(result.output).toContain('package.json');
  });

  it('refuses a path that escapes the remote directory', async () => {
    const { port } = fakePort(() => outcome(''));
    const result = await executeTool(
      'read',
      { path: '../outside' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(true);
  });
});

describe('remote edit tool', () => {
  it('refuses an edit without a prior remote read', async () => {
    const { port } = fakePort(() => outcome(''));
    const result = await executeTool(
      'edit',
      { path: 'a.txt', old_string: 'a', new_string: 'b' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('read the file first');
  });

  it('verifies the hash, replaces, and writes over SFTP', async () => {
    const original = Buffer.from('hello world\n');
    const { port, writes, commands } = fakePort(() => outcome(original.toString('base64')));
    const ctx = remoteCtx();
    const state = createToolSessionState();
    await executeTool('read', { path: 'a.txt' }, ctx, state, baseDeps({ remoteExec: port }));
    const result = await executeTool(
      'edit',
      { path: 'a.txt', old_string: 'world', new_string: 'there' },
      ctx,
      state,
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe('/srv/app/a.txt');
    expect(Buffer.from(writes[0]?.contentBase64 ?? '', 'base64').toString()).toBe('hello there\n');
    expect(commands.some((command) => command.startsWith('setsid'))).toBe(false);
  });

  it('refuses when the file changed since the read', async () => {
    const first = Buffer.from('one\n');
    const second = Buffer.from('two\n');
    let count = 0;
    const { port } = fakePort(() => outcome((count++ === 0 ? first : second).toString('base64')));
    const ctx = remoteCtx();
    const state = createToolSessionState();
    await executeTool('read', { path: 'a.txt' }, ctx, state, baseDeps({ remoteExec: port }));
    const result = await executeTool(
      'edit',
      { path: 'a.txt', old_string: 'one', new_string: 'three' },
      ctx,
      state,
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('file changed since read');
  });
});

describe('remote write tool', () => {
  it('creates the directory first and writes the content over SFTP', async () => {
    const { port, writes, commands } = fakePort(() => outcome(''));
    const result = await executeTool(
      'write',
      { path: 'src/new/file.txt', content: 'body\n' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    // The read that detects the existing line ending runs first, then mkdir -p.
    expect(commands[1]).toBe(`mkdir -p '/srv/app/src/new'`);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe('/srv/app/src/new/file.txt');
    expect(Buffer.from(writes[0]?.contentBase64 ?? '', 'base64').toString()).toBe('body\n');
  });

  it('refuses to write a path that is a remote directory', async () => {
    const { port } = fakePort(() => outcome('TUFFDIR\nx\n'));
    const result = await executeTool(
      'write',
      { path: 'src', content: 'body' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('path is a directory');
  });
});

describe('remote glob tool', () => {
  it('runs find with ignored dir clauses and filters with the pattern', async () => {
    const { port, commands } = fakePort(() =>
      outcome('/srv/app/src/index.ts\n/srv/app/package.json\n/srv/app/dist/out.js\n'),
    );
    const result = await executeTool(
      'glob',
      { pattern: '**/*.ts' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(commands[0]).toContain('find ');
    expect(commands[0]).toContain(`'/srv/app'`);
    expect(commands[0]).toContain(`-not -path '*/.git/*'`);
    expect(commands[0]).toContain(`-not -path '*/node_modules/*'`);
    expect(result.output).toBe('src/index.ts');
  });

  it('reports no match with the pattern named', async () => {
    const { port } = fakePort(() => outcome('/srv/app/src/index.ts\n'));
    const result = await executeTool(
      'glob',
      { pattern: '**/*.rs' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('no files matched **/*.rs');
  });
});

describe('remote grep tool', () => {
  it('parses path:line:text rows relative to the remote base', async () => {
    const { port, commands } = fakePort(() => outcome('/srv/app/src/index.ts:3:const x = 1\n'));
    const result = await executeTool(
      'grep',
      { pattern: 'const' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(commands[0]).toContain('grep -rnI');
    expect(commands[0]).toContain('--exclude-dir=.git');
    expect(commands[0]).toContain(`-- 'const' '/srv/app'`);
    expect(result.output).toBe('src/index.ts:3: const x = 1');
  });

  it('treats grep exit code 1 as no matches, not a failure', async () => {
    const { port } = fakePort(() => outcome('', 1));
    const result = await executeTool(
      'grep',
      { pattern: 'nothing' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('no matches for nothing');
  });

  it('passes -l, -c, --include and -i through the flag head, the glob quoted', () => {
    expect(remoteGrepFlags({ mode: 'files', caseSensitive: false, glob: '*.ts' })).toContain('-l');
    expect(remoteGrepFlags({ mode: 'count', caseSensitive: true, glob: null })).toContain('-c');
    expect(remoteGrepFlags({ mode: 'files', caseSensitive: false, glob: '*.ts' })).toContain('-i');
    expect(remoteGrepFlags({ mode: 'content', caseSensitive: true, glob: '*.md' })).toContain(
      "'--include=*.md'",
    );
  });

  it('quotes the glob so a hostile glob cannot inject a remote command', () => {
    const flags = remoteGrepFlags({
      mode: 'content',
      caseSensitive: true,
      glob: '*.ts; touch /tmp/pwned',
    });
    expect(flags).toContain("'--include=*.ts; touch /tmp/pwned'");
    for (const flag of flags) {
      if (flag.includes('touch /tmp/pwned')) {
        expect(flag.startsWith("'--include=")).toBe(true);
        expect(flag.endsWith("'")).toBe(true);
      }
    }
  });
});

describe('remote bash tool', () => {
  it('runs the command through the exec port and mirrors the local markers', async () => {
    const { port, commands } = fakePort((request) => {
      if (request.command === 'ls') return outcome('file.txt\n');
      if (request.command === 'slow') return { output: 'x', code: null, timedOut: true, failedToRun: false, aborted: false };
      if (request.command === 'quiet') return { output: '', code: null, timedOut: false, failedToRun: true, aborted: false };
      return { output: 'y', code: null, timedOut: false, failedToRun: false, aborted: true };
    });
    const deps = baseDeps({ remoteExec: port });
    const ok = await executeTool('bash', { command: 'ls' }, remoteCtx(), createToolSessionState(), deps);
    expect(ok.isError).toBe(false);
    expect(ok.output).toBe('file.txt\n');

    const timed = await executeTool('bash', { command: 'slow' }, remoteCtx(), createToolSessionState(), deps);
    expect(timed.isError).toBe(true);
    expect(timed.output).toContain('[timed out after 120000ms]');

    const idle = await executeTool('bash', { command: 'quiet' }, remoteCtx(), createToolSessionState(), deps);
    expect(idle.isError).toBe(true);
    expect(idle.output).toContain('[no output for 60s; the command was stopped before finishing]');
    expect(idle.output).toContain('Do not claim this command passed; it did not finish.');

    const aborted = await executeTool('bash', { command: 'stop' }, remoteCtx(), createToolSessionState(), deps);
    expect(aborted.isError).toBe(true);
    expect(aborted.output).toContain('[aborted]');
    expect(commands.every((command) => command === 'ls' || command === 'slow' || command === 'quiet' || command === 'stop')).toBe(true);
  });

  it('resolves a cwd argument inside the remote directory', async () => {
    const { port, commands } = fakePort(() => outcome(''));
    await executeTool(
      'bash',
      { command: 'ls', cwd: 'src' },
      remoteCtx(),
      createToolSessionState(),
      baseDeps({ remoteExec: port }),
    );
    expect(commands[0]).toBe('ls');
  });
});

describe('remote routing', () => {
  it('answers a tool whose turn has no remote machine with the plain executor', async () => {
    const { port } = fakePort(() => outcome(''));
    const ctx = { ...remoteCtx(), remote: undefined };
    const result = await executeTool('read', { path: 'a.txt' }, ctx, createToolSessionState(), baseDeps({ remoteExec: port }));
    // Without ctx.remote the local executor ran and failed on a missing local file.
    expect(result.isError).toBe(true);
  });
});
