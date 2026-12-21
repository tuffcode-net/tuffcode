import { browserRefRegistry } from '@tuffcode/contracts';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdapterDeps, AdapterLogger, ExtraToolRunner, TurnContext } from '@tuffcode/contracts';
import {
  approvalInputFor,
  classifyExtraTool,
  classifyTool,
  createToolSessionState,
  executeTool,
  isReadOnlyCommand,
  isReadOnlyCommandFor,
  readOnlyCommandRefusal,
  ripgrepArgs,
} from './tools.js';
import { shellFamiliesFor } from './readonly-shell.js';

const LF = String.fromCharCode(10);
const CRLF = String.fromCharCode(13) + LF;

const logger: AdapterLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const deps: AdapterDeps = {
  logger,
  resolveCommand: async () => null,
  env: {},
};

// The fallback tests force a null resolution; this finds a real ripgrep so the
// end-to-end ripgrep test can be skipped, not failed, on a host without one.
const probe = promisify(execFile);
const rgPath = await probe(process.platform === 'win32' ? 'where' : 'which', ['rg'], {
  windowsHide: true,
  timeout: 10000,
})
  .then(
    ({ stdout }) =>
      stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? null,
  )
  .catch(() => null);

const rgDeps: AdapterDeps = {
  ...deps,
  resolveCommand: async (name) => (name === 'rg' ? rgPath : null),
};

let root: string;

function context(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    turnId: 'turn_1',
    cwd: root,
    systemPrompt: '',
    permissionMode: 'full-auto',
    model: 'test-model',
    brainSlice: '',
    attachments: [],
    vision: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'tuffcode-openai-tools-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Grandchildren are reaped by the OS on the platform clock, so these tests poll the real
// pid; fake timers cannot drive another process.
// The adapters package targets ES2023, so Promise.withResolvers is not in its lib.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`process ${String(pid)} is still alive`);
    await delay(25);
  }
}

/** The pid echoed by the shell fixture; the first line is the only number printed. */
function echoedPid(output: string): number {
  const match = /^(\d+)$/m.exec(output);
  if (match === null) throw new Error(`no grandchild pid in output: ${output}`);
  return Number.parseInt(match[1] ?? '', 10);
}

describe('read and edit', () => {
  it('rejects edit before read', async () => {
    await writeFile(join(root, 'a.txt'), 'alpha' + LF);
    const state = createToolSessionState();
    const result = await executeTool(
      'edit',
      { path: 'a.txt', old_string: 'alpha', new_string: 'beta' },
      context(),
      state,
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('read the file first');
  });

  it('rejects paths outside the worktree root', async () => {
    const state = createToolSessionState();
    const result = await executeTool('read', { path: '../outside.txt' }, context(), state, deps);
    expect(result.isError).toBe(true);
    expect(result.output).toBe('path escapes root: ../outside.txt');
  });

  it('lists a directory instead of failing with EISDIR', async () => {
    await mkdir(join(root, 'src', 'nested'), { recursive: true });
    await writeFile(join(root, 'src', 'b.ts'), 'b');
    await writeFile(join(root, 'src', 'a.ts'), 'a');
    const result = await executeTool(
      'read',
      { path: 'src' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('src is a directory (3 entries):');
    expect(result.output).not.toContain('EISDIR');
    const a = result.output.indexOf('a.ts');
    const b = result.output.indexOf('b.ts');
    const nested = result.output.indexOf('nested/');
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(nested);
  });

  it('round-trips CRLF files and keeps untouched lines', async () => {
    const file = join(root, 'crlf.txt');
    await writeFile(file, 'one' + CRLF + 'alpha' + CRLF + 'three' + CRLF);
    const state = createToolSessionState();
    const read = await executeTool('read', { path: 'crlf.txt' }, context(), state, deps);
    expect(read.isError).toBe(false);
    expect(read.output).toBe('1: one' + LF + '2: alpha' + LF + '3: three');

    const edit = await executeTool(
      'edit',
      { path: 'crlf.txt', old_string: 'alpha', new_string: 'beta' },
      context(),
      state,
      deps,
    );
    expect(edit.isError).toBe(false);
    expect(edit.output).toBe('edited crlf.txt: replaced 1 occurrence(s)');
    const bytes = await readFile(file, 'utf8');
    expect(bytes).toBe('one' + CRLF + 'beta' + CRLF + 'three' + CRLF);
  });

  it('rejects edits after the file changed', async () => {
    const file = join(root, 'changed.txt');
    await writeFile(file, 'alpha' + LF);
    const state = createToolSessionState();
    await executeTool('read', { path: 'changed.txt' }, context(), state, deps);
    await writeFile(file, 'alpha changed' + LF);
    const result = await executeTool(
      'edit',
      { path: 'changed.txt', old_string: 'alpha', new_string: 'beta' },
      context(),
      state,
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('file changed since read');
  });

  it('requires context for ambiguous matches', async () => {
    await writeFile(join(root, 'dup.txt'), 'same' + LF + 'same' + LF);
    const state = createToolSessionState();
    await executeTool('read', { path: 'dup.txt' }, context(), state, deps);
    const result = await executeTool(
      'edit',
      { path: 'dup.txt', old_string: 'same', new_string: 'other' },
      context(),
      state,
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('add surrounding context');
  });

  it('extracts numbered lines from a PDF', async () => {
    await writeFile(join(root, 'doc.pdf'), buildPdf('BT /F1 24 Tf 72 720 Td (Hello PDF) Tj ET'));
    const state = createToolSessionState();
    const result = await executeTool('read', { path: 'doc.pdf' }, context(), state, deps);
    expect(result.isError).toBe(false);
    expect(result.output).toBe('1: Hello PDF');
  });

  it('pages through a PDF with offset, limit and the showing note', async () => {
    const content =
      'BT /F1 12 Tf 72 720 Td (alpha) Tj ET' +
      LF +
      'BT /F1 12 Tf 72 700 Td (beta) Tj ET';
    await writeFile(join(root, 'doc.pdf'), buildPdf(content));
    const state = createToolSessionState();
    const first = await executeTool('read', { path: 'doc.pdf', limit: 1 }, context(), state, deps);
    expect(first.isError).toBe(false);
    expect(first.output).toBe('1: alpha' + LF + '[showing lines 1-1 of 2]');
    const second = await executeTool('read', { path: 'doc.pdf', offset: 2 }, context(), state, deps);
    expect(second.isError).toBe(false);
    expect(second.output).toBe('2: beta');
  });

  it('still fails for a non-PDF binary and for editing a PDF', async () => {
    await writeFile(join(root, 'img.bin'), Buffer.from([0x00, 0xff, 0x10, 0x80]));
    const state = createToolSessionState();
    const binary = await executeTool('read', { path: 'img.bin' }, context(), state, deps);
    expect(binary.isError).toBe(true);
    expect(binary.output).toBe('cannot read img.bin: binary or non-UTF-8 file');

    await writeFile(join(root, 'doc.pdf'), buildPdf('BT /F1 24 Tf 72 720 Td (Hello PDF) Tj ET'));
    await executeTool('read', { path: 'doc.pdf' }, context(), state, deps);
    const edit = await executeTool(
      'edit',
      { path: 'doc.pdf', old_string: 'Hello', new_string: 'Goodbye' },
      context(),
      state,
      deps,
    );
    expect(edit.isError).toBe(true);
    expect(edit.output).toBe('cannot edit doc.pdf: binary or non-UTF-8 file');
  });
});

/** Builds a minimal valid one-page PDF around one content stream, ASCII only. */
function buildPdf(contentStream: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${contentStream.length} >>${LF}stream${LF}${contentStream}${LF}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  // The binary comment line after the header is the standard PDF marker; it also
  // makes the bytes fail the UTF-8 decode, which is how a real PDF reaches the
  // extractor branch.
  let pdf = '%PDF-1.4' + LF + '%' + String.fromCharCode(0xe2, 0xe3, 0xcf, 0xd3) + LF;
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj${LF}${body}${LF}endobj${LF}`;
  }
  const xrefStart = pdf.length;
  pdf += `xref${LF}0 ${objects.length + 1}${LF}`;
  pdf += '0000000000 65535 f ' + LF;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n ` + LF;
  }
  pdf += `trailer${LF}<< /Size ${objects.length + 1} /Root 1 0 R >>${LF}`;
  pdf += `startxref${LF}${xrefStart}${LF}%%EOF${LF}`;
  return Buffer.from(pdf, 'latin1');
}

describe('write, glob, and grep', () => {
  it('preserves the existing EOL on write', async () => {
    const file = join(root, 'eol.txt');
    await writeFile(file, 'old' + CRLF);
    const result = await executeTool(
      'write',
      { path: 'eol.txt', content: 'a' + LF + 'b' + LF },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('a' + CRLF + 'b' + CRLF);
  });

  it('writes new files with LF', async () => {
    const result = await executeTool(
      'write',
      { path: 'nested/new.txt', content: 'x' + LF },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(await readFile(join(root, 'nested', 'new.txt'), 'utf8')).toBe('x' + LF);
  });

  it('lists files with forward slashes', async () => {
    await writeFile(join(root, 'a.ts'), '');
    await writeFile(join(root, 'b.js'), '');
    const result = await executeTool(
      'glob',
      { pattern: '**/*.ts' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('a.ts');
  });

  it('finds matches with grep and reports line numbers', async () => {
    await writeFile(join(root, 'grep.txt'), 'alpha' + LF + 'beta' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'beta' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('grep.txt:2: beta');
  });

  it('returns an error for an invalid regex', async () => {
    const result = await executeTool(
      'grep',
      { pattern: '(' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('invalid regular expression');
  });
});

describe('grep modes on the Node fallback', () => {
  it('returns one path per matching file in files mode', async () => {
    await writeFile(join(root, 'a.txt'), 'alpha' + LF);
    await writeFile(join(root, 'b.txt'), 'nothing here' + LF);
    await writeFile(join(root, 'c.txt'), 'alpha again' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output.split(LF).toSorted()).toEqual(['a.txt', 'c.txt']);
  });

  it('returns path:count in count mode', async () => {
    await writeFile(join(root, 'a.txt'), 'alpha' + LF + 'alpha' + LF + 'beta' + LF);
    await writeFile(join(root, 'b.txt'), 'beta' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'count' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('a.txt:2');
  });

  it('honours case_sensitive', async () => {
    await writeFile(join(root, 'case.txt'), 'Beta' + LF);
    const sensitive = await executeTool(
      'grep',
      { pattern: 'beta' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(sensitive.output).toBe('no matches for beta');
    const insensitive = await executeTool(
      'grep',
      { pattern: 'beta', case_sensitive: false },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(insensitive.output).toBe('case.txt:1: Beta');
  });

  it('filters files with glob', async () => {
    await writeFile(join(root, 'a.ts'), 'alpha' + LF);
    await writeFile(join(root, 'a.js'), 'alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files', glob: '**/*.ts' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('a.ts');
  });

  it('skips ignored directories', async () => {
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'alpha' + LF);
    await writeFile(join(root, 'keep.txt'), 'alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('keep.txt');
  });

  it('matches CRLF files without the carriage return', async () => {
    await writeFile(join(root, 'crlf.txt'), 'one' + CRLF + 'alpha' + CRLF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('crlf.txt:2: alpha');
  });

  it('skips binary files', async () => {
    await writeFile(
      join(root, 'blob.dat'),
      Buffer.concat([Buffer.from('alpha'), Buffer.from([0]), Buffer.from('tail' + LF)]),
    );
    await writeFile(join(root, 'text.txt'), 'alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('text.txt');
  });

  it('stops at max_results', async () => {
    await writeFile(
      join(root, 'many.txt'),
      ['alpha one', 'alpha two', 'alpha three'].join(LF) + LF,
    );
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', max_results: 2 },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output.split(LF)).toEqual(['many.txt:1: alpha one', 'many.txt:2: alpha two']);
  });

  it('searches a single file path', async () => {
    await writeFile(join(root, 'one.txt'), 'alpha' + LF);
    await writeFile(join(root, 'two.txt'), 'alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', path: 'one.txt' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('one.txt:1: alpha');
  });

  it('searches tracked dot directories', async () => {
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'run: alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('.github/workflows/ci.yml');
  });
});

describe('ripgrep args', () => {
  const base = {
    pattern: 'alpha',
    caseSensitive: true,
    glob: null,
    maxResults: 200,
    searchPath: '.',
  };

  it('builds the content flag set', () => {
    expect(ripgrepArgs({ ...base, mode: 'content' })).toEqual([
      '--no-heading',
      '--line-number',
      '--with-filename',
      '--color',
      'never',
      '--path-separator',
      '/',
      '--hidden',
      '--glob',
      '!.git',
      '--max-count',
      '200',
      '--',
      'alpha',
      '.',
    ]);
  });

  it('swaps the mode flag per mode', () => {
    const files = ripgrepArgs({ ...base, mode: 'files' });
    expect(files).toContain('--files-with-matches');
    expect(files).not.toContain('--count');
    expect(files).not.toContain('--max-count');

    const count = ripgrepArgs({ ...base, mode: 'count' });
    expect(count).toContain('--count');
    expect(count).not.toContain('--files-with-matches');
    // A count must stay exact, so it is not capped per file.
    expect(count).not.toContain('--max-count');
  });

  it('adds --ignore-case and --glob only when asked', () => {
    const plain = ripgrepArgs({ ...base, mode: 'content' });
    expect(plain).not.toContain('--ignore-case');

    const insensitive = ripgrepArgs({ ...base, mode: 'content', caseSensitive: false });
    expect(insensitive).toContain('--ignore-case');

    const filtered = ripgrepArgs({ ...base, mode: 'content', glob: '**/*.ts' });
    expect(filtered[filtered.indexOf('--glob') + 1]).toBe('!.git');
    expect(filtered[filtered.indexOf('**/*.ts') - 1]).toBe('--glob');
  });

  it('searches hidden paths but never the VCS directory', () => {
    for (const mode of ['content', 'files', 'count'] as const) {
      const args = ripgrepArgs({ ...base, mode });
      expect(args).toContain('--hidden');
      expect(args[args.indexOf('--glob') + 1]).toBe('!.git');
      expect(args).not.toContain('--no-ignore');
    }
  });
});

describe('grep through ripgrep', () => {
  it.runIf(rgPath !== null)('returns the same shapes as the fallback', async () => {
    await mkdir(join(root, 'nested'), { recursive: true });
    await writeFile(join(root, 'nested', 'a.txt'), 'alpha' + LF + 'beta' + LF);
    const content = await executeTool(
      'grep',
      { pattern: 'beta' },
      context(),
      createToolSessionState(),
      rgDeps,
    );
    expect(content.isError).toBe(false);
    expect(content.output).toBe('nested/a.txt:2: beta');

    const files = await executeTool(
      'grep',
      { pattern: 'beta', mode: 'files' },
      context(),
      createToolSessionState(),
      rgDeps,
    );
    expect(files.isError).toBe(false);
    expect(files.output).toBe('nested/a.txt');

    const count = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'count' },
      context(),
      createToolSessionState(),
      rgDeps,
    );
    expect(count.isError).toBe(false);
    expect(count.output).toBe('nested/a.txt:1');

    const empty = await executeTool(
      'grep',
      { pattern: 'zzz' },
      context(),
      createToolSessionState(),
      rgDeps,
    );
    expect(empty.isError).toBe(false);
    expect(empty.output).toBe('no matches for zzz');
  });

  it.runIf(rgPath !== null)(
    'surfaces the ripgrep error line for a pattern it rejects',
    async () => {
      await writeFile(join(root, 'a.txt'), 'ab' + LF);
      // Valid for the JavaScript engine, unsupported by ripgrep's regex engine.
      const result = await executeTool(
        'grep',
        { pattern: '(?<=a)b' },
        context(),
        createToolSessionState(),
        rgDeps,
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain('regex parse error');
    },
  );

  it.runIf(rgPath !== null)('searches tracked dot directories', async () => {
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'run: alpha' + LF);
    const result = await executeTool(
      'grep',
      { pattern: 'alpha', mode: 'files' },
      context(),
      createToolSessionState(),
      rgDeps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toBe('.github/workflows/ci.yml');
  });
});

describe('bash', () => {
  // These are integration tests against real child processes: the watchdog lives in
  // the parent but the output that resets it comes from another process, so fake
  // timers cannot drive them. The windows are kept short (100ms to 1.6s).
  it('runs a command and captures output', async () => {
    const result = await executeTool(
      'bash',
      { command: 'echo hello' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(false);
    expect(result.output).toContain('hello');
  });

  it('stops a silent command at the idle watchdog and refuses to call it a pass', async () => {
    await writeFile(
      join(root, 'silent.mjs'),
      'process.stdout.write("started" + String.fromCharCode(10));' +
        LF +
        'setTimeout(() => {}, 60000);' +
        LF,
    );
    const started = Date.now();
    const result = await executeTool(
      'bash',
      { command: 'node silent.mjs', idle_timeout_ms: 800 },
      context(),
      createToolSessionState(),
      deps,
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(true);
    expect(result.output).toContain('started');
    expect(result.output).toContain(
      '[no output for 800ms; the command was stopped before finishing]',
    );
    expect(result.output).toContain('Do not claim this command passed; it did not finish.');
    expect(result.output).not.toContain('timed out');
    expect(elapsed).toBeLessThan(5000);
  });

  it('does not kill a command that keeps printing, however slowly', async () => {
    await writeFile(
      join(root, 'chatty.mjs'),
      [
        'let ticks = 0;',
        'const handle = setInterval(() => {',
        '  ticks += 1;',
        '  process.stdout.write("tick " + String(ticks) + String.fromCharCode(10));',
        '  if (ticks >= 8) clearInterval(handle);',
        '}, 200);',
        '',
      ].join(LF),
    );
    const started = Date.now();
    const result = await executeTool(
      'bash',
      { command: 'node chatty.mjs', idle_timeout_ms: 800 },
      context(),
      createToolSessionState(),
      deps,
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(false);
    expect(result.output).toContain('tick 8');
    expect(result.output).not.toContain('no output for');
    expect(elapsed).toBeGreaterThanOrEqual(1400);
  });

  it('keeps the output of a failing command and does not blame the watchdog', async () => {
    await writeFile(
      join(root, 'boom.mjs'),
      'process.stdout.write("boom" + String.fromCharCode(10));' + LF + 'process.exit(1);' + LF,
    );
    const result = await executeTool(
      'bash',
      { command: 'node boom.mjs', idle_timeout_ms: 800 },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('boom');
    expect(result.output).not.toContain('no output for');
    expect(result.output).not.toContain('timed out');
  });

  it('stops a command that waits for input instead of hanging to the hard timeout', async () => {
    await writeFile(join(root, 'stdin.mjs'), 'process.stdin.resume();' + LF);
    const started = Date.now();
    const result = await executeTool(
      'bash',
      { command: 'node stdin.mjs', idle_timeout_ms: 800 },
      context(),
      createToolSessionState(),
      deps,
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(true);
    expect(result.output).toContain(
      '[no output for 800ms; the command was stopped before finishing]',
    );
    expect(result.output).toContain('Do not claim this command passed; it did not finish.');
    expect(elapsed).toBeLessThan(5000);
  });

  it('kills a command that exceeds the timeout', async () => {
    const command = process.platform === 'win32' ? 'ping -n 6 127.0.0.1 >nul' : 'sleep 5';
    const started = Date.now();
    const result = await executeTool(
      'bash',
      { command, timeout_ms: 1000 },
      context(),
      createToolSessionState(),
      deps,
    );
    const elapsed = Date.now() - started;
    expect(result.isError).toBe(true);
    expect(result.output).toContain('timed out');
    expect(result.output).not.toContain('no output for');
    expect(elapsed).toBeLessThan(4000);
  });

  it('raises an idle window below the floor to 100ms and names the window it used', async () => {
    await writeFile(join(root, 'quiet.mjs'), 'setTimeout(() => {}, 60000);' + LF);
    const result = await executeTool(
      'bash',
      { command: 'node quiet.mjs', idle_timeout_ms: 50 },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain(
      '[no output for 100ms; the command was stopped before finishing]',
    );
    expect(result.output).not.toContain('timed out');
  });

  it('keeps the hard timeout in charge when the idle window is longer', async () => {
    const command = process.platform === 'win32' ? 'ping -n 6 127.0.0.1 >nul' : 'sleep 5';
    const result = await executeTool(
      'bash',
      { command, timeout_ms: 1000, idle_timeout_ms: 600000 },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('timed out after 1000ms');
    expect(result.output).not.toContain('no output for');
  });

  it.runIf(process.platform !== 'win32')(
    'kills a background grandchild when the idle watchdog stops the command',
    async () => {
      const result = await executeTool(
        'bash',
        { command: 'sleep 300 & echo $!; wait', idle_timeout_ms: 800 },
        context(),
        createToolSessionState(),
        deps,
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain('[no output for 800ms');
      await expectGone(echoedPid(result.output));
    },
  );

  it.runIf(process.platform !== 'win32')(
    'kills a background grandchild when the hard timeout stops the command',
    async () => {
      const result = await executeTool(
        'bash',
        { command: 'sleep 300 & echo $!; sleep 300', timeout_ms: 1000 },
        context(),
        createToolSessionState(),
        deps,
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain('timed out after 1000ms');
      await expectGone(echoedPid(result.output));
    },
  );

  it.runIf(process.platform !== 'win32')(
    'kills a background grandchild when the turn is aborted',
    async () => {
      const controller = new AbortController();
      const running = executeTool(
        'bash',
        { command: 'sleep 300 & echo $!; wait', timeout_ms: 10000 },
        context({ signal: controller.signal }),
        createToolSessionState(),
        deps,
      );
      // The abort has to land while the command is silent, so it needs the real clock.
      setTimeout(() => {
        controller.abort();
      }, 300);
      const result = await running;
      expect(result.output).toContain('[aborted]');
      await expectGone(echoedPid(result.output));
    },
  );
});

describe('isReadOnlyCommand', () => {
  it('allows the read-only commands an explorer or planner needs', () => {
    const allowed = [
      'ls',
      'ls -la',
      'dir',
      'pwd',
      'cd src',
      'echo hello',
      'cat package.json',
      'type package.json',
      'head -n 5 README.md',
      'tail -n 5 README.md',
      'wc -l src/index.ts',
      'where node',
      'git status',
      'git status --porcelain',
      'git log --oneline -5',
      'git show HEAD',
      'git diff --stat',
      'git branch',
      'git branch --show-current',
      'git branch -a -v',
      'git rev-parse --abbrev-ref HEAD',
      'git ls-files src',
      'git grep -n needle',
      'git grep -C 3 needle',
      'git log -C',
      'git blame src/index.ts',
      'git remote',
      'git remote -v',
      'rg needle',
      'rg -n "needle" src',
      'rg curl',
      'find . -name "*.ts" -type f',
      'grep -rn "needle" src',
      'Get-ChildItem -Path src -Recurse',
      'Select-String -Path *.ts -Pattern needle',
      'Get-Content package.json',
      'Get-Location',
      'Test-Path src',
      'Resolve-Path src',
      'Measure-Object -InputObject 1,2',
      'gci src',
      'gc package.json',
      'sls needle src',
      'gl',
      'gps',
      'git log && git status',
      'ls | wc -l',
      'git log\ngit status',
      'git log\r\ngit status',
      'git status 2>&1',
      'git log 2>&1 | head -n 5',
    ];
    for (const command of allowed) expect(isReadOnlyCommand(command), command).toBe(true);
  });

  it('allows only the null device the running shell understands', () => {
    // The resolved shell is PowerShell or cmd on Windows and bash elsewhere, and the
    // other platform's null device is a file write there.
    const here =
      process.platform === 'win32'
        ? ['ls -la 2>NUL', 'ls >NUL', 'git log --oneline -5 2>NUL']
        : [
            'rg needle 2>/dev/null',
            'git log --oneline -5 2>/dev/null',
            'find . -name "*.ts" 2>/dev/null',
            'grep -rn "needle" src 2>/dev/null',
            'git diff --stat 2> /dev/null',
            'ls >/dev/null',
          ];
    for (const command of here) expect(isReadOnlyCommand(command), command).toBe(true);
    const there =
      process.platform === 'win32'
        ? ['rg needle 2>/dev/null', 'ls >/dev/null']
        : ['ls -la 2>NUL', 'ls >NUL'];
    for (const command of there) expect(isReadOnlyCommand(command), command).toBe(false);
  });

  it('refuses the backslash inputs that only bash reads as escapes', () => {
    // `\` is an ordinary character under PowerShell and cmd, where these start a
    // program. Checked per shell so the assertion runs on every platform: Windows
    // refuses the line when any shell it can spawn refuses it.
    const denied = [
      'ls "\\"; node evil.js #"',
      'ls \\; node evil.js',
      'dir "\\" & node evil.js & rem "',
      'ls \\| node --version',
      'dir \\| node --version',
    ];
    for (const command of denied) {
      const readOnly = shellFamiliesFor('win32').every((shell) =>
        isReadOnlyCommandFor(command, shell, 'win32'),
      );
      expect(readOnly, command).toBe(false);
    }
  });

  it('refuses writes, chains, redirects, substitutions and unknown programs', () => {
    const denied = [
      '',
      '   ',
      'garbage command',
      'npm install',
      'pnpm test',
      'git commit -m x',
      'git push',
      'git checkout main',
      'git branch -d main',
      'git branch -D main',
      'git branch -m old new',
      'git branch --delete main',
      'git branch --force x',
      'git branch --set-upstream-to=origin/main',
      'git log --output=x',
      'git log -p --format=%s$IFS--output=file',
      'git log --output x',
      'git log --outp=x',
      'git log "--output=x"',
      'git diff "--output=x"',
      'git diff --output=x',
      'git diff --outp=x',
      'git log -O order.txt',
      'git log --ext-diff',
      'git log --ext-dif',
      'git show --textconv',
      'git show --textcon',
      'git log --open-files-in-pager=calc',
      'git log --open=calc',
      'git log --paginate',
      'git log --pag',
      'git log --config-env=a=b',
      'git log --exec-p=C:\\x',
      'git log --git-d=C:\\x',
      'git log --work-t=C:\\x',
      'git -c alias.x=!calc log',
      'git --exec-path=C:\\x log',
      'git --git-dir=C:\\x status',
      'git --work-tree=C:\\x status',
      'git remote add origin x',
      'git remote set-url origin x',
      'Remove-Item x',
      'Move-Item a b',
      'Copy-Item a b',
      'Start-Process calc',
      'Start-Job calc',
      'Invoke-Expression calc',
      'Invoke-Command calc',
      'iex calc',
      'type Invoke-Command',
      'echo Invoke-RestMethod x',
      'curl https://example.com',
      'wget https://example.com',
      'rg --pre calc foo',
      'rg "--pre=prog" foo',
      'rg --pre-glob *.ts --pre calc foo',
      'rg --hostname-bin calc foo',
      'rg --config rg.conf foo',
      'rg --config=rg.conf foo',
      'rg -z foo',
      'rg -nz foo',
      'find . -exec calc {} ;',
      'find . -execdir calc {} ;',
      'find . -ok calc {} ;',
      'find . -delete',
      'find . "-delete"',
      'find . -fprint out.txt',
      'find . -fls out.txt',
      'Get-ChildItem | ForEach-Object { Remove-Item $_ }',
      'Get-Content x -OutFile y',
      'Get-ChildItem (Remove-Item x)',
      'type Remove-Item',
      'echo $(Remove-Item x)',
      'echo (Remove-Item x)',
      'FOO=bar ls',
      'ls > out.txt',
      'ls >> out.txt',
      'ls 2> out.txt',
      'ls 2>out.txt',
      'ls 1>out.txt',
      'ls >> /dev/null',
      'ls 2>>/dev/null',
      'ls 2>&2',
      'ls 1>&2',
      'ls >/dev/null/../out.txt',
      'ls &> out.txt',
      'ls; rm -rf x',
      'ls && rm -rf x',
      'ls || rm -rf x',
      'ls | sh',
      'ls & rm -rf x',
      'ls\nrm -rf x',
      'echo `whoami`',
      'cat < file',
      'ls --% rm x',
      'rm -rf x',
      'mv a b',
      'cp a b',
      'mkdir x',
      'touch x',
      'sed -i s/a/b/ x',
      'node -e "require(1)"',
      './ls',
      'C:\\Windows\\System32\\cmd.exe /c dir',
      'bash -c "rm -rf x"',
      'git log -c',
      'git',
      'ls;;',
      '&&',
      '|',
    ];
    for (const command of denied) expect(isReadOnlyCommand(command), command).toBe(false);
  });

  it('names the allowlist and the running platform null device when it refuses', () => {
    const refusal = readOnlyCommandRefusal('ls 2>out.txt');
    expect(refusal).toContain('bash only runs read-only commands for this agent');
    expect(refusal).toContain(
      'git status/log/show/diff/branch/rev-parse/ls-files/grep/blame/remote',
    );
    expect(refusal).toContain('2>&1');
    // The other platform's null device is a file write here, so only one is named.
    expect(refusal).toContain(process.platform === 'win32' ? '2>NUL' : '2>/dev/null');
    expect(refusal).not.toContain(process.platform === 'win32' ? '2>/dev/null' : '2>NUL');
    expect(refusal).toContain('every other redirect is refused');
    expect(readOnlyCommandRefusal('git status 2>&1')).toBeNull();
    expect(readOnlyCommandRefusal('ls 2>out.txt')).not.toBeNull();
  });
});

describe('classifyTool', () => {
  it('allows read tools in every mode', () => {
    expect(classifyTool('read', {}, 'read-only')).toBe('allow');
    expect(classifyTool('glob', {}, 'read-only')).toBe('allow');
    expect(classifyTool('grep', {}, 'read-only')).toBe('allow');
  });

  it('allows a read-only command in read-only mode and denies the rest', () => {
    expect(classifyTool('bash', { command: 'git log --oneline' }, 'read-only')).toBe('allow');
    expect(classifyTool('bash', { command: 'ls' }, 'read-only')).toBe('allow');
    expect(classifyTool('bash', { command: 'git commit -m x' }, 'read-only')).toBe('deny');
    expect(classifyTool('bash', { command: 'npm install' }, 'read-only')).toBe('deny');
    expect(classifyTool('bash', {}, 'read-only')).toBe('deny');
    expect(classifyTool('bash', { command: 42 }, 'read-only')).toBe('deny');
    expect(classifyTool('write', { path: 'a' }, 'read-only')).toBe('deny');
    expect(classifyTool('edit', { path: 'a', old_string: 'x', new_string: 'y' }, 'read-only')).toBe(
      'deny',
    );
  });

  it('asks for writes in ask mode and allows them in accept-edits', () => {
    expect(classifyTool('write', {}, 'ask')).toBe('approve');
    expect(classifyTool('write', {}, 'accept-edits')).toBe('allow');
    expect(classifyTool('bash', {}, 'accept-edits')).toBe('approve');
    expect(classifyTool('write', {}, 'read-only')).toBe('deny');
  });

  it('asks before destructive commands in full-auto', () => {
    expect(classifyTool('bash', { command: 'rm -rf /' }, 'full-auto')).toBe('approve');
    expect(classifyTool('bash', { command: 'echo hi' }, 'full-auto')).toBe('allow');
  });

  it('routes an extra tool name through the extra classifier', () => {
    expect(classifyTool('memory', { action: 'search' }, 'read-only')).toBe('allow');
    expect(classifyTool('mcp', { action: 'call' }, 'ask')).toBe('approve');
    expect(classifyTool('config', { action: 'settings.set' }, 'read-only')).toBe('deny');
  });
});

describe('classifyExtraTool', () => {
  const MODES = ['read-only', 'ask', 'accept-edits', 'full-auto'] as const;

  function decisions(
    name: Parameters<typeof classifyExtraTool>[0],
    args: Record<string, unknown>,
  ): string[] {
    return MODES.map((mode) => classifyExtraTool(name, args, mode));
  }

  it('allows a memory search in every mode', () => {
    expect(decisions('memory', { action: 'search' })).toEqual(['allow', 'allow', 'allow', 'allow']);
  });

  it('denies an MCP listing in read-only mode because it spawns the servers', () => {
    expect(decisions('mcp', { action: 'list' })).toEqual(['deny', 'allow', 'allow', 'allow']);
  });

  it('allows a config listing in every mode because it only reads rows', () => {
    expect(decisions('config', { action: 'list' })).toEqual(['allow', 'allow', 'allow', 'allow']);
  });

  it('classifies the write actions across the four modes', () => {
    expect(decisions('memory', { action: 'add' })).toEqual(['deny', 'approve', 'allow', 'allow']);
    expect(decisions('mcp', { action: 'call' })).toEqual(['deny', 'approve', 'approve', 'allow']);
    expect(decisions('config', { action: 'provider.add' })).toEqual([
      'deny',
      'approve',
      'approve',
      'approve',
    ]);
    expect(decisions('config', { action: 'provider.model.add' })).toEqual([
      'deny',
      'approve',
      'approve',
      'approve',
    ]);
    expect(decisions('config', { action: 'mcp.add' })).toEqual([
      'deny',
      'approve',
      'approve',
      'approve',
    ]);
    expect(decisions('config', { action: 'settings.set' })).toEqual([
      'deny',
      'approve',
      'approve',
      'approve',
    ]);
  });

  it('asks before a web fetch until full-auto and before any config change', () => {
    expect(decisions('web_fetch', { url: 'https://example.test' })).toEqual([
      'deny',
      'approve',
      'approve',
      'allow',
    ]);
    expect(decisions('web_search', { query: 'tuffcode' })).toEqual([
      'deny',
      'approve',
      'approve',
      'allow',
    ]);
    expect(classifyExtraTool('config', { action: 'settings.set' }, 'full-auto')).toBe('approve');
  });

  it('names the provider and the exact query on a search approval', () => {
    expect(
      approvalInputFor('web_search', { query: 'brave api quota' }, { webSearchProvider: 'brave' }),
    ).toEqual({ provider: 'brave', query: 'brave api quota' });
    // A model-supplied provider must not relabel the card: the server's value wins.
    expect(
      approvalInputFor(
        'web_search',
        { query: 'x', provider: 'exa' },
        { webSearchProvider: 'brave' },
      ),
    ).toEqual({ query: 'x', provider: 'brave' });
    expect(approvalInputFor('web_search', { query: 'q' }, {})).toEqual({ query: 'q' });
    expect(approvalInputFor('bash', { command: 'ls' }, { webSearchProvider: 'brave' })).toEqual({
      command: 'ls',
    });
    expect(approvalInputFor('web_search', null, { webSearchProvider: 'brave' })).toBeNull();
  });

  it('asks before a config change in accept-edits mode', () => {
    expect(classifyExtraTool('config', { action: 'provider.model.add' }, 'accept-edits')).toBe(
      'approve',
    );
    expect(classifyExtraTool('memory', { action: 'add' }, 'accept-edits')).toBe('allow');
    expect(classifyExtraTool('mcp', { action: 'call' }, 'accept-edits')).toBe('approve');
  });

  it('asks for browser interactions, fails closed on an unknown ref, and always asks for a submit', () => {
    browserRefRegistry.reset();
    // No snapshot yet: an unknown ref asks in every mode rather than guessing.
    for (const action of ['click', 'type', 'scroll', 'press']) {
      expect(
        classifyExtraTool('browser', { action, ref: 9, role: 'button', name: 'Go' }, 'full-auto'),
      ).toBe('approve');
    }
    browserRefRegistry.remember([
      { ref: 1, role: 'button', name: 'Menu', submit: false, password: false, form: false },
      { ref: 2, role: 'button', name: 'Sign in', submit: true, password: false, form: true },
      { ref: 3, role: 'input', name: 'Password', submit: false, password: true, form: true },
    ]);
    const safe = { action: 'click', ref: 1, role: 'button', name: 'Menu' };
    expect(classifyExtraTool('browser', safe, 'read-only')).toBe('deny');
    expect(classifyExtraTool('browser', safe, 'ask')).toBe('approve');
    expect(classifyExtraTool('browser', safe, 'accept-edits')).toBe('approve');
    expect(classifyExtraTool('browser', safe, 'full-auto')).toBe('allow');
    expect(classifyExtraTool('browser', { ...safe, submit: true }, 'full-auto')).toBe('approve');
    // Read-only denies before any approval can be requested.
    expect(classifyExtraTool('browser', { ...safe, submit: true }, 'read-only')).toBe('deny');
    // The ref may arrive as @eN, the shape the declared schema uses.
    expect(classifyExtraTool('browser', { ...safe, ref: '@e1' }, 'full-auto')).toBe('allow');
    expect(
      classifyExtraTool(
        'browser',
        { action: 'click', ref: '@e2', role: 'button', name: 'Sign in' },
        'full-auto',
      ),
    ).toBe('approve');
    // A submit button and a password field ask in every mode.
    expect(
      classifyExtraTool('browser', { action: 'click', ref: 2, role: 'button', name: 'Sign in' }, 'full-auto'),
    ).toBe('approve');
    expect(
      classifyExtraTool(
        'browser',
        { action: 'type', ref: 3, role: 'input', name: 'Password', text: 'x' },
        'full-auto',
      ),
    ).toBe('approve');
    browserRefRegistry.reset();
  });

  it('allows every read-only browser action in every mode', () => {
    for (const action of ['snapshot', 'console', 'requests', 'url']) {
      expect(decisions('browser', { action })).toEqual(['allow', 'allow', 'allow', 'allow']);
    }
    for (const mode of MODES) {
      // An interaction follows the ladder; a missing action is always refused.
      expect(classifyExtraTool('browser', {}, mode)).toBe('deny');
    }
  });

  it('denies an unknown or missing action for every extra tool', () => {
    for (const mode of MODES) {
      expect(classifyExtraTool('mcp', { action: 'destroy' }, mode)).toBe('deny');
      expect(classifyExtraTool('memory', {}, mode)).toBe('deny');
      expect(classifyExtraTool('config', { action: 'provider.delete' }, mode)).toBe('deny');
      expect(classifyExtraTool('config', { action: 'Provider.Add' }, mode)).toBe('deny');
    }
  });

  it('trims a config action before classifying it', () => {
    expect(classifyExtraTool('config', { action: 'provider.add ' }, 'read-only')).toBe('deny');
    expect(classifyExtraTool('config', { action: 'provider.add' }, 'read-only')).toBe('deny');
    expect(classifyExtraTool('config', { action: 'provider.add ' }, 'full-auto')).toBe('approve');
    expect(classifyExtraTool('config', { action: 'provider.add' }, 'full-auto')).toBe('approve');
  });
});

describe('extra tool execution', () => {
  it('routes the call through the runner with the turn cwd', async () => {
    const calls: { name: string; args: Record<string, unknown>; cwd: string }[] = [];
    const runner: ExtraToolRunner = async (name, args, ctx) => {
      calls.push({ name, args, cwd: ctx.cwd });
      return { output: 'two entries: build uses pnpm', isError: false };
    };
    const result = await executeTool(
      'memory',
      { action: 'search', query: 'build' },
      context(),
      createToolSessionState(),
      deps,
      runner,
    );

    expect(result).toEqual({ output: 'two entries: build uses pnpm', isError: false });
    expect(calls).toEqual([
      { name: 'memory', args: { action: 'search', query: 'build' }, cwd: root },
    ]);
  });

  it('caps the runner output at 64 KiB', async () => {
    const runner: ExtraToolRunner = async () => ({ output: 'x'.repeat(70 * 1024), isError: false });
    const result = await executeTool(
      'mcp',
      { action: 'list' },
      context(),
      createToolSessionState(),
      deps,
      runner,
    );

    expect(result.isError).toBe(false);
    expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(result.output.endsWith('[output truncated]')).toBe(true);
  });

  it('reports the tool as unavailable without a runner', async () => {
    const result = await executeTool(
      'mcp',
      { action: 'list' },
      context(),
      createToolSessionState(),
      deps,
    );
    expect(result).toEqual({
      output: 'tool "mcp" is not available in this session',
      isError: true,
    });
  });

  it('reports a runner failure as a tool error', async () => {
    const runner: ExtraToolRunner = async () => {
      throw new Error('mcp server offline');
    };
    const result = await executeTool(
      'config',
      { action: 'settings.set', key: 'theme', value: 'dark' },
      context(),
      createToolSessionState(),
      deps,
      runner,
    );
    expect(result).toEqual({ output: 'mcp server offline', isError: true });
  });

  it('rejects non-object arguments before calling the runner', async () => {
    let called = false;
    const runner: ExtraToolRunner = async () => {
      called = true;
      return { output: 'ok', isError: false };
    };
    const result = await executeTool(
      'memory',
      'search',
      context(),
      createToolSessionState(),
      deps,
      runner,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain('JSON object');
    expect(called).toBe(false);
  });

  it('still rejects an unknown tool name', async () => {
    const result = await executeTool('deploy', {}, context(), createToolSessionState(), deps);
    expect(result).toEqual({ output: 'unknown tool: deploy', isError: true });
  });
});

describe('post-write diagnostics', () => {
  it('appends the port block to an edit and to a write', async () => {
    const seen: { cwd: string; path: string; text: string }[] = [];
    const withPort: AdapterDeps = {
      ...deps,
      diagnostics: async (input) => {
        seen.push(input);
        return 'diagnostics: no errors';
      },
    };
    await writeFile(join(root, 'a.txt'), 'alpha' + LF);
    const state = createToolSessionState();
    await executeTool('read', { path: 'a.txt' }, context(), state, withPort);

    const edit = await executeTool(
      'edit',
      { path: 'a.txt', old_string: 'alpha', new_string: 'beta' },
      context(),
      state,
      withPort,
    );
    expect(edit.output).toBe(
      'edited a.txt: replaced 1 occurrence(s)' + LF + LF + 'diagnostics: no errors',
    );
    expect(seen[0]).toEqual({ cwd: root, path: join(root, 'a.txt'), text: 'beta' + LF });

    const write = await executeTool(
      'write',
      { path: 'b.txt', content: 'hello' + LF },
      context(),
      state,
      withPort,
    );
    expect(write.output).toBe('wrote b.txt (6 bytes)' + LF + LF + 'diagnostics: no errors');
    expect(seen[1]?.text).toBe('hello' + LF);
  });

  it('keeps a successful result when the port returns null or throws', async () => {
    const nullPort: AdapterDeps = { ...deps, diagnostics: async () => null };
    const throwingPort: AdapterDeps = {
      ...deps,
      diagnostics: async () => {
        throw new Error('lsp exploded');
      },
    };
    const state = createToolSessionState();

    const written = await executeTool(
      'write',
      { path: 'a.txt', content: 'x' },
      context(),
      state,
      nullPort,
    );
    expect(written).toEqual({ output: 'wrote a.txt (1 bytes)', isError: false });

    const thrown = await executeTool(
      'write',
      { path: 'b.txt', content: 'y' },
      context(),
      state,
      throwingPort,
    );
    expect(thrown).toEqual({ output: 'wrote b.txt (1 bytes)', isError: false });
  });

  it('does not call the port when the edit fails', async () => {
    let calls = 0;
    const withPort: AdapterDeps = {
      ...deps,
      diagnostics: async () => {
        calls += 1;
        return 'diagnostics: no errors';
      },
    };
    const result = await executeTool(
      'edit',
      { path: 'missing.txt', old_string: 'a', new_string: 'b' },
      context(),
      createToolSessionState(),
      withPort,
    );
    expect(result.isError).toBe(true);
    expect(calls).toBe(0);
  });
});

describe('subagent tool retryability', () => {
  function refusal(message: string, code: string): Error {
    const error = new Error(message);
    Object.assign(error, { code });
    return error;
  }

  it('marks a raw spawn failure retryable', async () => {
    const withPort: AdapterDeps = {
      ...deps,
      spawnSubagent: async () => {
        throw new Error('worktree creation failed');
      },
    };

    const result = await executeTool(
      'subagent',
      { action: 'spawn', type: 'explorer', task: 'map the repo' },
      context(),
      createToolSessionState(),
      withPort,
    );

    expect(result).toEqual({ output: 'worktree creation failed', isError: true, retryable: true });
  });

  it('does not mark a port refusal retryable', async () => {
    const withPort: AdapterDeps = {
      ...deps,
      spawnSubagent: async () => {
        throw refusal('subagents cannot spawn their own subagents', 'permission-denied');
      },
    };

    const result = await executeTool(
      'subagent',
      { action: 'spawn', type: 'explorer', task: 'map the repo' },
      context(),
      createToolSessionState(),
      withPort,
    );

    expect(result).toEqual({
      output: 'subagents cannot spawn their own subagents',
      isError: true,
    });
  });

  it('marks a raw control failure retryable and a refusal final', async () => {
    const raw: AdapterDeps = {
      ...deps,
      subagentControl: async () => {
        throw new Error('child process is not reachable');
      },
    };
    const refused: AdapterDeps = {
      ...deps,
      subagentControl: async () => {
        throw refusal('no such child: sub_9', 'not-found');
      },
    };

    const retryable = await executeTool(
      'subagent',
      { action: 'status', id: 'sub_9' },
      context(),
      createToolSessionState(),
      raw,
    );
    const final = await executeTool(
      'subagent',
      { action: 'status', id: 'sub_9' },
      context(),
      createToolSessionState(),
      refused,
    );

    expect(retryable).toEqual({
      output: 'child process is not reachable',
      isError: true,
      retryable: true,
    });
    expect(final).toEqual({ output: 'no such child: sub_9', isError: true });
  });
});
