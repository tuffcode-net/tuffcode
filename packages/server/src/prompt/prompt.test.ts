import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TurnToolOptions } from '@tuffcode/contracts';
import type { PromptSection } from '@tuffcode/prompt';
import {
  CORE_SYSTEM_PROMPT,
  CUSTOM_INSTRUCTIONS_HEADING,
  CUSTOM_INSTRUCTION_TOKEN_BUDGET,
  PROJECT_RULES_HEADING,
  estimateTokens,
} from '@tuffcode/prompt';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALWAYS_TOKEN_BUDGET, RETRIEVAL_TOKEN_BUDGET } from '../brain/selector.js';
import { RpcError } from '../errors.js';
import { promptToolOptions, turnToolPolicyFor } from '../runner/turn-options.js';
import { createTestContext, type TestContext } from '../test-support.js';
import { createPromptHandlers } from './rpc.js';
import {
  REVIEW_COMMENT_CHARS,
  REVIEW_COMMENT_LIMIT,
  REVIEW_COMMENT_TOKEN_BUDGET,
  planPrompt,
} from './service.js';

const ISO = '2026-11-24T10:00:00.000Z';

interface PreviewResult {
  sections: PromptSection[];
  total: number;
  injectedIds?: string[];
  injectionReasons?: Record<string, string>;
}

function preview(ctx: TestContext, message: string): PreviewResult {
  const handler = createPromptHandlers({ repos: ctx.repos }).get('prompt.preview');
  if (handler === undefined) throw new Error('prompt.preview is not registered');
  return handler({ threadId: 'thr_p', message }) as PreviewResult;
}

const NO_SERVER_TOOLS: TurnToolOptions = {
  subagent: false,
  extra: false,
  todo: false,
  skill: false,
  webFetch: false,
  webSearch: false,
  browser: false,
  mcp: false,
};

const ALL_SERVER_TOOLS: TurnToolOptions = {
  subagent: true,
  extra: true,
  todo: true,
  skill: true,
  webFetch: true,
  webSearch: true,
  browser: true,
  mcp: true,
};

function previewWithServerTools(
  ctx: TestContext,
  message: string,
  serverTools: TurnToolOptions,
): PreviewResult {
  const handler = createPromptHandlers({
    repos: ctx.repos,
    runner: { serverToolsFor: () => serverTools },
  }).get('prompt.preview');
  if (handler === undefined) throw new Error('prompt.preview is not registered');
  return handler({ threadId: 'thr_p', message }) as PreviewResult;
}

describe('prompt planning', () => {
  let contexts: TestContext[] = [];

  function setup(): TestContext {
    const ctx = createTestContext();
    contexts.push(ctx);
    ctx.repos.projects.add({
      id: 'prj_p',
      name: 'preview',
      path: ctx.env.root,
      defaultBranch: 'main',
      createdAt: ISO,
    });
    ctx.repos.threads.create({
      id: 'thr_p',
      projectId: 'prj_p',
      parentThreadId: null,
      title: 'preview thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: 'main',
      createdAt: ISO,
      updatedAt: ISO,
    });
    return ctx;
  }

  beforeEach(() => {
    contexts = [];
  });

  afterEach(() => {
    for (const ctx of contexts) ctx.dispose();
    contexts = [];
  });

  it('returns exactly the planner sections, in order', () => {
    const ctx = setup();
    ctx.repos.settings.patch({ customInstructions: 'Prefer pnpm. Never force push.' });
    ctx.repos.brain.upsert({
      kind: 'rule',
      scope: 'global',
      text: 'never use emdash',
      appliesTo: 'all',
    });
    ctx.repos.brain.upsert({
      kind: 'memory',
      scope: 'global',
      text: 'preview must match the send path',
    });
    const message = 'how do I run the preview';
    const thread = ctx.repos.threads.get('thr_p');
    const project = ctx.repos.projects.get('prj_p');
    if (thread === undefined || project === undefined) throw new Error('fixture is incomplete');

    const settings = ctx.repos.settings.get();
    const plan = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: promptToolOptions(turnToolPolicyFor(ctx.repos, thread, settings), undefined),
    });
    const result = preview(ctx, message);

    expect(result.sections).toEqual(plan.assembly.sections);
    expect(result.total).toBe(plan.assembly.total);
    expect(result.sections.map((section) => section.name)).toEqual([
      'base',
      'environment',
      'variant',
      'investigation',
      'editing',
      'shell',
      'tracking',
      'delegation',
      'memory',
      'skill-guidance',
      'web',
      'browser',
      'diagnostics',
      'frontend',
      'custom-instructions',
      'available-skills',
      'brain-always',
      'retrieved-memory',
      'turn-context',
      'user-message',
    ]);
    expect(result.sections[0]?.text).toBe(CORE_SYSTEM_PROMPT);
    expect(result.sections.at(-1)?.text).toBe(message);

    const system = result.sections
      .filter((section) => section.name !== 'user-message')
      .map((section) => section.text)
      .join('\n\n');
    expect(system).toBe(plan.assembly.systemPrompt);
    expect(system).toContain('Prefer pnpm. Never force push.');
    expect(system).toContain('never use emdash');
    expect(system).toContain('preview must match the send path');
    // A thread without a worktree previews against the project path.
    expect(system).toContain(ctx.env.root);
  });

  it('expands a mention into the prompt and leaves the transcript message raw', () => {
    const ctx = setup();
    writeFileSync(join(ctx.env.root, 'notes.txt'), 'alpha\nbeta');
    const message = 'please read @notes.txt and explain it';
    const thread = ctx.repos.threads.get('thr_p');
    const project = ctx.repos.projects.get('prj_p');
    if (thread === undefined || project === undefined) throw new Error('fixture is incomplete');

    const settings = ctx.repos.settings.get();
    const plan = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: promptToolOptions(turnToolPolicyFor(ctx.repos, thread, settings), undefined),
    });
    const result = preview(ctx, message);

    // preview.preview and the turn runner share planPrompt, so the sections match.
    expect(result.sections).toEqual(plan.assembly.sections);
    const mentioned = result.sections.find((entry) => entry.name === 'mentions');
    expect(mentioned?.text).toContain('## Mentioned files');
    expect(mentioned?.text).toContain('### notes.txt:1-2');
    expect(mentioned?.text).toContain('1 | alpha');
    expect(mentioned?.text).toContain('2 | beta');
    // Expansion is prompt-only: the last section is exactly what the user typed.
    expect(result.sections.at(-1)?.text).toBe(message);
    expect(result.sections.at(-1)?.text).not.toContain('alpha');
  });

  it('previews the project rules section with its token count and file paths', () => {
    const ctx = setup();
    ctx.repos.settings.patch({ customInstructions: 'Prefer pnpm.' });
    writeFileSync(join(ctx.env.root, 'AGENTS.md'), 'Run the narrow test first.\n');
    mkdirSync(join(ctx.env.root, '.tuffcode', 'rules'), { recursive: true });
    writeFileSync(
      join(ctx.env.root, '.tuffcode', 'rules', 'testing.md'),
      'Name tests after the behaviour they pin.\n',
    );

    const result = preview(ctx, 'run the tests');

    expect(result.sections.map((section) => section.name)).toEqual([
      'base',
      'environment',
      'variant',
      'investigation',
      'editing',
      'shell',
      'tracking',
      'delegation',
      'memory',
      'skill-guidance',
      'web',
      'browser',
      'diagnostics',
      'frontend',
      'custom-instructions',
      'project-rules',
      'available-skills',
      'turn-context',
      'user-message',
    ]);
    const section = result.sections.find((entry) => entry.name === 'project-rules');
    expect(section?.text.startsWith(PROJECT_RULES_HEADING)).toBe(true);
    expect(section?.tokens).toBe(estimateTokens(section?.text ?? ''));
    expect(section?.tokens).toBeGreaterThan(0);
    expect(section?.text).toContain('### AGENTS.md');
    expect(section?.text).toContain('### .tuffcode/rules/testing.md');
    expect(section?.text.indexOf('### AGENTS.md')).toBeLessThan(
      section?.text.indexOf('### .tuffcode/rules/testing.md') ?? -1,
    );
    expect(result.total).toBe(result.sections.reduce((sum, entry) => sum + entry.tokens, 0));
  });

  it('applies a glob-scoped rule only when the message names a matching path', () => {
    const ctx = setup();
    mkdirSync(join(ctx.env.root, '.tuffcode', 'rules'), { recursive: true });
    writeFileSync(
      join(ctx.env.root, '.tuffcode', 'rules', 'web.md'),
      ['---', 'globs: apps/web/**', '---', 'Use the design tokens for colour.'].join('\n'),
    );

    const matching = preview(ctx, 'fix apps/web/src/app.tsx');
    const section = matching.sections.find((entry) => entry.name === 'project-rules');
    expect(section?.text).toContain('### .tuffcode/rules/web.md');
    expect(section?.text).toContain('Use the design tokens for colour.');

    const unrelated = preview(ctx, 'fix the server tests');
    expect(unrelated.sections.some((entry) => entry.name === 'project-rules')).toBe(false);
  });

  it('injects the edit-tuffcode body when the message asks to change Tuffcode', () => {
    const ctx = setup();

    const result = preview(ctx, 'add this MCP server with this token');
    const skills = result.sections.find((section) => section.name === 'skills');

    expect(skills).toBeDefined();
    expect(skills?.text).toContain('### Skill: edit-tuffcode');
    expect(skills?.text).toContain('`config` tool');
    expect(skills?.text).toContain('keychain');
    const available = result.sections.find((section) => section.name === 'available-skills');
    expect(available?.text ?? '').not.toContain('- edit-tuffcode:');
  });

  it('does not inject the edit-tuffcode body for an ordinary request', () => {
    const ctx = setup();

    const result = preview(ctx, 'how do I run the preview');

    expect(result.sections.some((section) => section.name === 'skills')).toBe(false);
    const available = result.sections.find((section) => section.name === 'available-skills');
    expect(available?.text).toContain('- edit-tuffcode:');
  });

  it('gates the edit-tuffcode body on the turn offering the config tool', () => {
    const ctx = setup();
    const thread = ctx.repos.threads.get('thr_p');
    const project = ctx.repos.projects.get('prj_p');
    if (thread === undefined || project === undefined) throw new Error('fixture is incomplete');
    const message = 'add this MCP server with this token';
    const settings = ctx.repos.settings.get();
    const without = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: {
        subagent: true,
        extra: false,
        todo: true,
        skill: true,
        webFetch: true,
        webSearch: true,
        browser: true,
        mcp: true,
      },
    });
    expect(without.assembly.systemPrompt).not.toContain('### Skill: edit-tuffcode');
    expect(without.assembly.systemPrompt).not.toContain('`config` tool');
    expect(without.assembly.systemPrompt).not.toContain('- edit-tuffcode:');

    const withTool = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: {
        subagent: true,
        extra: true,
        todo: true,
        skill: true,
        webFetch: true,
        webSearch: true,
        browser: true,
        mcp: true,
      },
    });
    expect(withTool.assembly.systemPrompt).toContain('### Skill: edit-tuffcode');
    expect(withTool.assembly.systemPrompt).toContain('`config` tool');
  });

  it('gates the browser-automation body on the turn offering the browser tool', () => {
    const ctx = setup();
    const thread = ctx.repos.threads.get('thr_p');
    const project = ctx.repos.projects.get('prj_p');
    if (thread === undefined || project === undefined) throw new Error('fixture is incomplete');
    const message = 'open localhost:5173 and fill the login form';
    const settings = ctx.repos.settings.get();
    const tools = {
      subagent: true,
      extra: true,
      todo: true,
      skill: true,
      webFetch: true,
      webSearch: true,
      mcp: true,
    };

    const without = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: { ...tools, browser: false },
    });
    // Without the tool, neither the body nor the available-skills line can appear.
    expect(without.assembly.systemPrompt).not.toContain('### Skill: browser-automation');
    expect(without.assembly.systemPrompt).not.toContain('- browser-automation:');
    expect(without.assembly.systemPrompt).not.toContain('Drive the built-in browser');

    const withTool = planPrompt(ctx.repos, {
      thread,
      project,
      message,
      settings,
      toolOptions: { ...tools, browser: true },
    });
    expect(withTool.assembly.systemPrompt).toContain('### Skill: browser-automation');
    expect(withTool.assembly.systemPrompt).toContain('Drive the built-in browser');

    // An ordinary message lists the skill instead of injecting it.
    const ordinary = planPrompt(ctx.repos, {
      thread,
      project,
      message: 'refactor the parser in src/parse.ts',
      settings,
      toolOptions: { ...tools, browser: true },
    });
    expect(ordinary.assembly.systemPrompt).not.toContain('### Skill: browser-automation');
    expect(ordinary.assembly.systemPrompt).toContain('- browser-automation:');
  });

  it('previews the cached session tools, not just the policy', () => {
    const ctx = setup();
    const message = 'add this MCP server with this token';

    const codex = previewWithServerTools(ctx, message, NO_SERVER_TOOLS);
    expect(codex.sections.some((section) => section.name === 'skills')).toBe(false);
    expect(codex.sections.find((section) => section.name === 'available-skills')).toBeUndefined();

    const claude = previewWithServerTools(ctx, message, ALL_SERVER_TOOLS);
    const skills = claude.sections.find((section) => section.name === 'skills');
    expect(skills?.text).toContain('### Skill: edit-tuffcode');
    expect(skills?.text).toContain('`config` tool');
  });

  it('emits diagnostics guidance when the cached session offers the tool', () => {
    const ctx = setup();
    const offered = previewWithServerTools(ctx, 'hello', {
      ...ALL_SERVER_TOOLS,
      diagnostics: true,
    });
    expect(offered.sections.some((section) => section.name === 'diagnostics')).toBe(true);

    const withheld = previewWithServerTools(ctx, 'hello', {
      ...ALL_SERVER_TOOLS,
      diagnostics: false,
    });
    expect(withheld.sections.some((section) => section.name === 'diagnostics')).toBe(false);
  });

  it('previews the child profile config exclusion', () => {
    const ctx = setup();
    ctx.repos.threads.create({
      id: 'thr_child',
      projectId: 'prj_p',
      parentThreadId: 'thr_p',
      title: 'child thread',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: 'main',
      createdAt: ISO,
      updatedAt: ISO,
    });
    ctx.repos.subagents.create({
      childId: 'sub_1',
      threadId: 'thr_p',
      type: 'explorer',
      providerId: 'prv_test',
      model: 'model-x',
      status: 'running',
      task: 'map the code',
      createdAt: ISO,
    });
    ctx.repos.subagents.setRunning('sub_1', 'thr_child', ISO);

    const handler = createPromptHandlers({
      repos: ctx.repos,
      runner: { serverToolsFor: () => ALL_SERVER_TOOLS },
    }).get('prompt.preview');
    if (handler === undefined) throw new Error('prompt.preview is not registered');
    const result = handler({
      threadId: 'thr_child',
      message: 'add this MCP server with this token',
    }) as PreviewResult;

    expect(result.sections.some((section) => section.name === 'skills')).toBe(false);
    expect(result.sections.find((section) => section.name === 'available-skills')).toBeUndefined();
  });

  it('keeps a search-only child from being told to write memory', () => {
    const ctx = setup();
    const addChild = (type: 'explorer' | 'worker', id: string): void => {
      ctx.repos.threads.create({
        id,
        projectId: 'prj_p',
        parentThreadId: 'thr_p',
        title: `${type} child`,
        providerId: 'prv_test',
        modelId: 'model-x',
        executionMode: 'work',
        permissionMode: 'ask',
        status: 'idle',
        worktreePath: null,
        branch: null,
        baseBranch: 'main',
        createdAt: ISO,
        updatedAt: ISO,
      });
      ctx.repos.subagents.create({
        childId: `sub_${id}`,
        threadId: 'thr_p',
        type,
        providerId: 'prv_test',
        model: 'model-x',
        status: 'running',
        task: 'map the code',
        createdAt: ISO,
      });
      ctx.repos.subagents.setRunning(`sub_${id}`, id, ISO);
    };
    addChild('explorer', 'thr_explorer');
    addChild('worker', 'thr_worker');

    const handler = createPromptHandlers({
      repos: ctx.repos,
      runner: { serverToolsFor: () => ALL_SERVER_TOOLS },
    }).get('prompt.preview');
    if (handler === undefined) throw new Error('prompt.preview is not registered');

    const explorer = handler({
      threadId: 'thr_explorer',
      message: 'map the code',
    }) as PreviewResult;
    const explorerMemory = explorer.sections.find((section) => section.name === 'memory')?.text;
    expect(explorerMemory).toContain('evidence you can look up');
    expect(explorerMemory).not.toContain('correct it with the memory tool');

    const worker = handler({ threadId: 'thr_worker', message: 'map the code' }) as PreviewResult;
    expect(worker.sections.find((section) => section.name === 'memory')?.text).toContain(
      'correct it with the memory tool',
    );
  });

  it('keeps the MCP sentence for a child whose profile offers it', () => {
    // The runner forces extra:false for every child because no profile offers config, but
    // every profile offers mcp. The capability must follow the profile, not that flag,
    // or the prompt drops the sentence while allowedToolSchemas still offers the tool.
    const ctx = setup();
    ctx.repos.threads.create({
      id: 'thr_child_mcp',
      projectId: 'prj_p',
      parentThreadId: 'thr_p',
      title: 'explorer child',
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: null,
      branch: null,
      baseBranch: 'main',
      createdAt: ISO,
      updatedAt: ISO,
    });
    ctx.repos.subagents.create({
      childId: 'sub_child_mcp',
      threadId: 'thr_p',
      type: 'explorer',
      providerId: 'prv_test',
      model: 'model-x',
      status: 'running',
      task: 'map the code',
      createdAt: ISO,
    });
    ctx.repos.subagents.setRunning('sub_child_mcp', 'thr_child_mcp', ISO);

    const handler = createPromptHandlers({
      repos: ctx.repos,
      runner: { serverToolsFor: () => ALL_SERVER_TOOLS },
    }).get('prompt.preview');
    if (handler === undefined) throw new Error('prompt.preview is not registered');

    const child = handler({ threadId: 'thr_child_mcp', message: 'map the code' }) as PreviewResult;
    expect(child.sections.find((section) => section.name === 'investigation')?.text).toContain(
      'List MCP tools',
    );
  });

  it('reports the injected brain ids and their reasons', () => {
    const ctx = setup();
    const rule = ctx.repos.brain.upsert({
      kind: 'rule',
      scope: 'global',
      text: 'never use emdash',
      appliesTo: 'all',
    });

    const result = preview(ctx, 'hello');
    expect(result.injectedIds).toEqual([rule.id]);
    expect(result.injectionReasons).toEqual({ [rule.id]: 'standing rule for every turn' });
    expect(result.sections.some((section) => section.name === 'brain-always')).toBe(true);
  });

  it('reports no injected ids when the brain kill switch is off', () => {
    const ctx = setup();
    ctx.repos.brain.upsert({
      kind: 'rule',
      scope: 'global',
      text: 'never use emdash',
      appliesTo: 'all',
    });
    ctx.repos.settings.patch({ brainEnabled: false });

    const result = preview(ctx, 'hello');
    expect(result.injectedIds).toEqual([]);
    expect(result.injectionReasons).toEqual({});
    expect(result.sections.some((section) => section.name === 'brain-always')).toBe(false);
  });

  it('never advances brain usage counters', () => {
    const ctx = setup();
    const entry = ctx.repos.brain.upsert({
      kind: 'memory',
      scope: 'global',
      text: 'countercheck marker',
    });
    preview(ctx, 'countercheck');
    expect(ctx.repos.brain.get(entry.id)?.useCount).toBe(0);
    expect(ctx.repos.brain.get(entry.id)?.lastUsedAt).toBeNull();
  });

  it('caps custom instructions at the shared token budget on a sentence boundary', () => {
    const ctx = setup();
    ctx.repos.settings.patch({
      customInstructions: 'Keep every answer short and concrete. '.repeat(400),
    });
    const section = preview(ctx, 'hello').sections.find(
      (entry) => entry.name === 'custom-instructions',
    );
    expect(section).toBeDefined();
    expect(section?.text.startsWith(CUSTOM_INSTRUCTIONS_HEADING)).toBe(true);
    const body = (section?.text ?? '').slice(CUSTOM_INSTRUCTIONS_HEADING.length).trim();
    expect(estimateTokens(body)).toBeLessThanOrEqual(CUSTOM_INSTRUCTION_TOKEN_BUDGET);
    expect(estimateTokens(body)).toBeGreaterThan(CUSTOM_INSTRUCTION_TOKEN_BUDGET - 500);
    expect(body.endsWith('concrete.')).toBe(true);
  });

  it('includes unresolved review comments and leaves resolved ones out', () => {
    const ctx = setup();
    ctx.repos.comments.create({
      id: 'rc_open',
      threadId: 'thr_p',
      filePath: 'src/a.ts',
      line: 12,
      side: 'new',
      body: 'Handle the null case.',
      createdAt: ISO,
    });
    ctx.repos.comments.create({
      id: 'rc_done',
      threadId: 'thr_p',
      filePath: 'src/b.ts',
      line: 3,
      side: 'old',
      body: 'Already fixed.',
      createdAt: ISO,
    });
    ctx.repos.comments.setResolved('rc_done', true);

    const section = preview(ctx, 'fix the review').sections.find(
      (entry) => entry.name === 'review-comments',
    );

    expect(section?.text).toContain('src/a.ts:12 (new): Handle the null case.');
    expect(section?.text).not.toContain('Already fixed.');
  });

  it('leaves out a comment an earlier turn already carried', () => {
    const ctx = setup();
    ctx.repos.comments.create({
      id: 'rc_sent',
      threadId: 'thr_p',
      filePath: 'src/sent.ts',
      line: 1,
      side: 'new',
      body: 'Already sent to the agent.',
      createdAt: ISO,
    });
    ctx.repos.comments.markDelivered(['rc_sent'], ISO);
    ctx.repos.comments.create({
      id: 'rc_new',
      threadId: 'thr_p',
      filePath: 'src/new.ts',
      line: 2,
      side: 'new',
      body: 'Not sent yet.',
      createdAt: ISO,
    });

    const section = preview(ctx, 'fix the review').sections.find(
      (entry) => entry.name === 'review-comments',
    );

    expect(section?.text).toContain('src/new.ts:2 (new): Not sent yet.');
    expect(section?.text).not.toContain('Already sent to the agent.');
  });

  it('keeps the newest comments and says how many were left out', () => {
    const ctx = setup();
    for (let index = 1; index <= REVIEW_COMMENT_LIMIT + 1; index += 1) {
      ctx.repos.comments.create({
        id: `rc_${index}`,
        threadId: 'thr_p',
        filePath: `src/f${index}.ts`,
        line: index,
        side: 'new',
        body: `body-${index}`,
        createdAt: ISO,
      });
    }

    const section = preview(ctx, 'fix the review').sections.find(
      (entry) => entry.name === 'review-comments',
    );
    const lines = section?.text.split('\n') ?? [];
    const entries = lines.filter((line) => line.startsWith('- '));

    expect(entries).toHaveLength(REVIEW_COMMENT_LIMIT);
    // Newest first: the last comment written is the first line, the oldest is dropped.
    expect(entries[0]).toContain(`src/f${REVIEW_COMMENT_LIMIT + 1}.ts`);
    expect(entries.at(-1)).toContain('src/f2.ts');
    expect(section?.text).not.toContain('src/f1.ts');
    expect(section?.text).toContain('1 more comment omitted');
  });

  it('truncates a long comment body to the character cap', () => {
    const ctx = setup();
    ctx.repos.comments.create({
      id: 'rc_long',
      threadId: 'thr_p',
      filePath: 'src/long.ts',
      line: 4,
      side: 'new',
      body: 'x'.repeat(REVIEW_COMMENT_CHARS + 100),
      createdAt: ISO,
    });

    const section = preview(ctx, 'fix the review').sections.find(
      (entry) => entry.name === 'review-comments',
    );

    expect(section?.text).toContain(`${'x'.repeat(REVIEW_COMMENT_CHARS - 3)}...`);
    expect(section?.text).not.toContain('x'.repeat(REVIEW_COMMENT_CHARS + 1));
  });

  it('holds the review comment section inside its token budget', () => {
    const ctx = setup();
    for (let index = 1; index <= 40; index += 1) {
      ctx.repos.comments.create({
        id: `rc_big_${index}`,
        threadId: 'thr_p',
        filePath: `src/big${index}.ts`,
        line: index,
        side: 'new',
        body: 'y'.repeat(REVIEW_COMMENT_CHARS),
        createdAt: ISO,
      });
    }

    const section = preview(ctx, 'fix the review').sections.find(
      (entry) => entry.name === 'review-comments',
    );
    const entries = (section?.text.split('\n') ?? []).filter((line) => line.startsWith('- '));

    expect(section).toBeDefined();
    // The heading and instruction add a small fixed cost over the list budget.
    expect(section?.tokens ?? 0).toBeLessThanOrEqual(REVIEW_COMMENT_TOKEN_BUDGET + 80);
    expect(entries.length).toBeLessThan(40);
    expect(entries[0]).toContain('src/big40.ts');
    expect(section?.text).toMatch(/\d+ more comments? omitted/);
  });

  it('omits the custom section when settings hold only whitespace', () => {
    const ctx = setup();
    ctx.repos.settings.patch({ customInstructions: '   \n  ' });
    const result = preview(ctx, 'hello');
    expect(result.sections.map((section) => section.name)).toEqual([
      'base',
      'environment',
      'variant',
      'investigation',
      'editing',
      'shell',
      'tracking',
      'delegation',
      'memory',
      'skill-guidance',
      'web',
      'browser',
      'diagnostics',
      'frontend',
      'available-skills',
      'turn-context',
      'user-message',
    ]);
    expect(
      result.sections.some((section) => section.text.includes(CUSTOM_INSTRUCTIONS_HEADING)),
    ).toBe(false);
  });

  it('keeps the brain budgets at 400 tokens each', () => {
    const ctx = setup();
    for (let index = 0; index < 40; index += 1) {
      ctx.repos.brain.upsert({
        kind: 'preference',
        scope: 'global',
        text: `preference ${index} ${'detail '.repeat(20)}`,
        importance: 0.5,
      });
    }
    for (let index = 0; index < 20; index += 1) {
      ctx.repos.brain.upsert({
        kind: 'memory',
        scope: 'global',
        text: `budgetmarker ${index} ${'context '.repeat(20)}`,
        importance: 0.9,
      });
    }

    const result = preview(ctx, 'budgetmarker context');
    const always = result.sections.find((section) => section.name === 'brain-always');
    const retrieved = result.sections.find((section) => section.name === 'retrieved-memory');

    expect(ALWAYS_TOKEN_BUDGET).toBe(400);
    expect(RETRIEVAL_TOKEN_BUDGET).toBe(400);
    expect(always).toBeDefined();
    expect(retrieved).toBeDefined();
    expect(always?.tokens).toBeLessThanOrEqual(ALWAYS_TOKEN_BUDGET);
    expect(retrieved?.tokens).toBeLessThanOrEqual(RETRIEVAL_TOKEN_BUDGET);
  });

  it('rejects an unknown thread instead of previewing an empty prompt', () => {
    const ctx = setup();
    const handler = createPromptHandlers({ repos: ctx.repos }).get('prompt.preview');
    if (handler === undefined) throw new Error('prompt.preview is not registered');
    try {
      handler({ threadId: 'thr_missing', message: 'hello' });
      expect.unreachable('preview should throw for an unknown thread');
    } catch (error) {
      expect(error).toBeInstanceOf(RpcError);
      expect((error as RpcError).code).toBe('not-found');
    }
  });
});
