import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CAPABILITIES } from '@tuffcode/contracts';
import { isInside } from '@tuffcode/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readStoredAttachment, storeAttachmentBytes } from './attachments/store.js';
import { addProject } from './projects.js';
import { buildHandoffDigest, HANDOFF_SUMMARY_HEADING } from './runner/turn-options.js';
import {
  addTestProvider,
  createTestContext,
  git,
  initRepo,
  type TestContext,
} from './test-support.js';
import {
  COMPACT_DIGEST_LIMIT,
  COMPACT_KEEP_MESSAGES,
  clearThread,
  compactThread,
  createThread,
  deleteThread,
  updateThread,
} from './threads.js';

describe('threads service', () => {
  let ctx: TestContext;
  let repo: string;

  beforeEach(async () => {
    ctx = createTestContext();
    repo = initRepo(join(ctx.env.root, 'thread-repo'));
    addTestProvider(ctx.repos);
  });

  afterEach(() => {
    ctx.dispose();
  });

  async function createTestThread(
    baseBranch?: string,
    workspace: 'folder' | 'worktree' = 'worktree',
  ) {
    const project = await addProject(ctx.repos, repo);
    return createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace,
      ...(baseBranch === undefined ? {} : { baseBranch }),
    });
  }

  it('provisions a worktree on a new tuffcode branch', async () => {
    const thread = await createTestThread();
    expect(thread.branch).toBe(`tuffcode/${thread.id}`);
    expect(thread.baseBranch).toBe('main');
    expect(thread.status).toBe('idle');
    expect(thread.worktreePath).not.toBeNull();
    const worktreePath = thread.worktreePath ?? '';
    expect(existsSync(worktreePath)).toBe(true);
    expect(isInside(realpathSync.native(repo), worktreePath)).toBe(false);
    expect(git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(thread.branch);

    const listed = git(repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/').toLowerCase();
    expect(listed).toContain(worktreePath.replace(/\\/g, '/').toLowerCase());
  });

  it('rejects a missing base branch', async () => {
    await expect(createTestThread('does-not-exist')).rejects.toThrow('base branch not found');
  });

  it('rejects a worktree root inside the project', async () => {
    ctx.repos.settings.patch({ worktreeRoot: join(repo, 'worktrees') });
    await expect(createTestThread()).rejects.toThrow('worktree root must be outside the project');
  });

  it('updates thread metadata', async () => {
    const thread = await createTestThread();
    const updated = updateThread(ctx.repos, {
      id: thread.id,
      title: 'Renamed',
      modelId: 'model-y',
      permissionMode: 'full-auto',
    });
    expect(updated.title).toBe('Renamed');
    expect(updated.modelId).toBe('model-y');
    expect(updated.permissionMode).toBe('full-auto');
    expect(updated.branch).toBe(thread.branch);
  });

  it('removes the worktree when deleting a thread', async () => {
    const thread = await createTestThread();
    const worktreePath = thread.worktreePath ?? '';
    await deleteThread(ctx.repos, thread.id, true);
    expect(existsSync(worktreePath)).toBe(false);
    expect(ctx.repos.threads.get(thread.id)).toBeUndefined();
    const listed = git(repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/').toLowerCase();
    expect(listed).not.toContain(worktreePath.replace(/\\/g, '/').toLowerCase());
  });

  it('keeps the worktree when deletion does not ask for removal', async () => {
    const thread = await createTestThread();
    const worktreePath = thread.worktreePath ?? '';
    await deleteThread(ctx.repos, thread.id, false);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('creates a folder thread in the project checkout without a branch', async () => {
    const project = await addProject(ctx.repos, repo);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    expect(thread.worktreePath).toBe(project.path);
    expect(thread.branch).toBeNull();
    expect(thread.baseBranch).toBe('main');
    const listed = git(repo, ['worktree', 'list', '--porcelain']).toLowerCase();
    expect(listed).not.toContain('tuffcode/');
  });

  it('defaults to the project folder when the request omits the workspace', async () => {
    const project = await addProject(ctx.repos, repo);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
    });
    expect(thread.worktreePath).toBe(project.path);
    expect(thread.branch).toBeNull();
  });

  it('forces folder mode when the capability is off even if a worktree is requested', async () => {
    ctx.repos.settings.patch({ capabilities: { ...DEFAULT_CAPABILITIES, worktrees: false } });
    const project = await addProject(ctx.repos, repo);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'worktree',
    });
    expect(thread.worktreePath).toBe(project.path);
    expect(thread.branch).toBeNull();
  });

  it('deleting a folder thread never removes the project checkout', async () => {
    const project = await addProject(ctx.repos, repo);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    await deleteThread(ctx.repos, thread.id, true);
    expect(ctx.repos.threads.get(thread.id)).toBeUndefined();
    expect(existsSync(join(repo, 'README.md'))).toBe(true);
    expect(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });

  it('deleting a worktree thread removes only its worktree', async () => {
    const project = await addProject(ctx.repos, repo);
    const folderThread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    const worktreeThread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'worktree',
    });
    const worktreePath = worktreeThread.worktreePath ?? '';
    expect(existsSync(worktreePath)).toBe(true);

    await deleteThread(ctx.repos, worktreeThread.id, true);
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(join(repo, 'README.md'))).toBe(true);
    expect(ctx.repos.threads.get(folderThread.id)).toBeDefined();
  });

  it('clears a thread and deletes attachment bytes no other message uses', async () => {
    const project = await addProject(ctx.repos, repo);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    const other = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    const shared = await storeAttachmentBytes('AAAA', 'image/png');
    const only = await storeAttachmentBytes('BBBB', 'image/png');
    const createdAt = new Date().toISOString();
    ctx.repos.messages.add({
      id: 'msg_clear',
      threadId: thread.id,
      role: 'user',
      content: 'two images',
      attachments: [
        { name: 'shared.png', id: shared, mimeType: 'image/png' },
        { name: 'only.png', id: only, mimeType: 'image/png' },
      ],
      createdAt,
    });
    ctx.repos.messages.add({
      id: 'msg_other',
      threadId: other.id,
      role: 'user',
      content: 'same image',
      attachments: [{ name: 'shared.png', id: shared, mimeType: 'image/png' }],
      createdAt,
    });

    const result = await clearThread(ctx.repos, thread.id);

    expect(result.messages).toBe(1);
    expect(await readStoredAttachment(only)).toBeNull();
    expect(await readStoredAttachment(shared)).not.toBeNull();
  });

  it('refuses to clear or compact while a turn is live, naming the status', async () => {
    const thread = await createTestThread(undefined, 'folder');
    for (const status of ['running', 'needs-approval'] as const) {
      ctx.repos.threads.update(thread.id, { status, updatedAt: new Date().toISOString() });
      await expect(clearThread(ctx.repos, thread.id)).rejects.toMatchObject({
        code: 'conflict',
        message: `stop the ${status} turn before clearing`,
      });
      await expect(compactThread(ctx.repos, thread.id)).rejects.toMatchObject({
        code: 'conflict',
        message: `stop the ${status} turn before compacting`,
      });
    }
  });

  it('drops a cleared thread turn history and keeps another thread turns', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const other = await createThread(ctx.repos, {
      projectId: thread.projectId,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'folder',
    });
    const createdAt = new Date().toISOString();
    for (const [turnId, threadId] of [
      ['turn_clear', thread.id],
      ['turn_keep', other.id],
    ] as const) {
      ctx.repos.turns.create({
        id: turnId,
        threadId,
        status: 'complete',
        injectedIds: [],
        createdAt,
      });
      ctx.repos.turns.finish(turnId, 'complete', createdAt);
    }

    await clearThread(ctx.repos, thread.id);

    expect(ctx.repos.turns.get('turn_clear')).toBeUndefined();
    expect(ctx.repos.turns.get('turn_keep')?.status).toBe('complete');
  });

  it('compacts a thread and deletes attachment bytes from folded messages', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const id = await storeAttachmentBytes('CCCC', 'image/png');
    const createdAt = new Date().toISOString();
    ctx.repos.messages.add({
      id: 'msg_folded',
      threadId: thread.id,
      role: 'user',
      content: 'old image',
      attachments: [{ name: 'old.png', id, mimeType: 'image/png' }],
      createdAt,
    });
    for (let index = 0; index < COMPACT_KEEP_MESSAGES; index += 1) {
      ctx.repos.messages.add({
        id: `msg_recent_${index}`,
        threadId: thread.id,
        role: 'user',
        content: `recent ${index}`,
        createdAt: new Date(Date.parse(createdAt) + index + 1).toISOString(),
      });
    }

    const result = await compactThread(ctx.repos, thread.id);

    expect(result.removed).toBe(1);
    expect(await readStoredAttachment(id)).toBeNull();
  });

  it('leaves the digest row a reload reads and never touches the event log', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    for (let index = 0; index < COMPACT_KEEP_MESSAGES + 3; index += 1) {
      const turnId = `turn_${index}`;
      ctx.repos.messages.add({
        id: `msg_${turnId}_user`,
        threadId: thread.id,
        role: 'user',
        content: `prompt ${index}`,
        createdAt: new Date(base + index * 2).toISOString(),
      });
      ctx.repos.messages.add({
        id: `msg_${turnId}_assistant`,
        threadId: thread.id,
        role: 'assistant',
        content: `answer ${index}`,
        createdAt: new Date(base + index * 2 + 1).toISOString(),
      });
      ctx.repos.events.append(
        thread.id,
        'turn.finished',
        { type: 'turn.finished', turnId, reason: 'complete' },
        new Date(base + index * 2 + 1).toISOString(),
      );
    }
    const eventsBefore = ctx.repos.events.since(thread.id, 0, 100);

    const result = await compactThread(ctx.repos, thread.id);

    expect(result.removed).toBe(14);
    const rows = ctx.repos.messages.list(thread.id);
    // A reload calls messages.list again, so the digest has to be a stored row.
    expect(rows).toHaveLength(COMPACT_KEEP_MESSAGES + 1);
    const digest = rows.find((message) => message.role === 'system');
    expect(digest?.content.startsWith('Compacted 14 earlier messages.')).toBe(true);
    expect(digest?.content).toContain('- user: prompt 0');
    expect(digest?.content).not.toContain('- system:');
    expect(digest?.content).not.toContain('Summary truncated');
    expect(rows.filter((message) => message.role === 'user').map((message) => message.content)).toEqual([
      'prompt 7',
      'prompt 8',
      'prompt 9',
      'prompt 10',
    ]);
    // The renderer hides the folded turns; the log itself stays append-only.
    expect(ctx.repos.events.since(thread.id, 0, 100)).toEqual(eventsBefore);
  });

  it('folds a whole turn when the keep boundary would split it', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    let index = 0;
    for (const turn of [1, 2, 3, 4]) {
      for (const role of ['user', 'assistant'] as const) {
        ctx.repos.messages.add({
          id: `msg_turn${turn}_${role}`,
          threadId: thread.id,
          role,
          content: `${role} ${turn}`,
          createdAt: new Date(base + index * 1000).toISOString(),
        });
        index += 1;
      }
    }
    ctx.repos.messages.add({
      id: 'msg_turn5_user',
      threadId: thread.id,
      role: 'user',
      content: 'user 5',
      createdAt: new Date(base + index * 1000).toISOString(),
    });

    const result = await compactThread(ctx.repos, thread.id);

    // The naive cut at index 1 would keep turn 1's answer and fold only its prompt,
    // hiding the answer without any digest line to replace it.
    expect(result).toEqual({ removed: 2, kept: 7 });
    const stored = ctx.repos.messages.list(thread.id);
    const digest = stored.find((message) => message.role === 'system');
    expect(digest?.content).toContain('- user: user 1');
    expect(digest?.content).toContain('- assistant: assistant 1');
    expect(
      stored.filter((message) => message.role !== 'system').map((message) => message.content),
    ).toEqual([
      'user 2',
      'assistant 2',
      'user 3',
      'assistant 3',
      'user 4',
      'assistant 4',
      'user 5',
    ]);
  });

  it('carries a previous digest whole into the next compact', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    let index = 0;
    const addRow = (role: 'user' | 'assistant', content: string, createdAt: number): void => {
      ctx.repos.messages.add({
        id: `msg_row${index}_${role}`,
        threadId: thread.id,
        role,
        content,
        createdAt: new Date(createdAt).toISOString(),
      });
      index += 1;
    };
    // The marker ends the last folded row, so it can only survive a second compact
    // if the previous digest is carried whole instead of collapsed to 100 characters.
    for (let row = 0; row < 20; row += 1) {
      const tail = row === 11 ? ' TAIL_MARKER' : '';
      addRow(
        row % 2 === 0 ? 'user' : 'assistant',
        `row ${row} ${'z'.repeat(40)}${tail}`,
        base + row * 1000,
      );
    }

    const first = await compactThread(ctx.repos, thread.id);
    expect(first).toEqual({ removed: 12, kept: 8 });
    const firstDigest = ctx.repos.messages
      .list(thread.id)
      .find((message) => message.role === 'system');
    if (firstDigest === undefined) throw new Error('first digest missing');
    expect(firstDigest.content.endsWith('TAIL_MARKER')).toBe(true);

    // Later messages sort after the digest, as real messages written after a compact do.
    const after = Date.parse(firstDigest.createdAt);
    for (let row = 0; row < 9; row += 1) {
      addRow(
        row % 2 === 0 ? 'user' : 'assistant',
        `later ${row} ${'w'.repeat(40)}`,
        after + (row + 1) * 1000,
      );
    }

    await compactThread(ctx.repos, thread.id);

    const rows = ctx.repos.messages.list(thread.id);
    const digests = rows.filter((message) => message.role === 'system');
    expect(digests).toHaveLength(1);
    const digest = digests[0]?.content ?? '';
    expect(digest).toContain('TAIL_MARKER');
    expect(digest).toContain('Compacted 12 earlier messages.');
    expect(digest).not.toContain('- system:');
    expect(digest).not.toContain('Summary truncated');
    expect(digest.length).toBeLessThanOrEqual(COMPACT_DIGEST_LIMIT);

    // The next fresh session reads the same stored row through the handoff summary.
    const handoff = buildHandoffDigest(rows) ?? '';
    expect(handoff).toContain('TAIL_MARKER');
    expect(handoff).toContain('Compacted 12 earlier messages.');
  });

  it('keeps one digest when a compact follows a single new turn', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    let index = 0;
    const addRow = (role: 'user' | 'assistant', content: string, createdAt: number): void => {
      ctx.repos.messages.add({
        id: `msg_row${index}_${role}`,
        threadId: thread.id,
        role,
        content,
        createdAt: new Date(createdAt).toISOString(),
      });
      index += 1;
    };
    for (let row = 0; row < COMPACT_KEEP_MESSAGES + 2; row += 1) {
      addRow(row % 2 === 0 ? 'user' : 'assistant', `row ${row}`, base + row * 1000);
    }

    await compactThread(ctx.repos, thread.id);
    const firstDigest = ctx.repos.messages
      .list(thread.id)
      .find((message) => message.role === 'system');
    if (firstDigest === undefined) throw new Error('first digest missing');

    // One new turn, written after the digest. The digest sorts last by createdAt, so
    // the naive cut at `length - COMPACT_KEEP_MESSAGES` keeps it in the tail and the
    // second compact appends a second digest row, which the renderer replays twice.
    const after = Date.parse(firstDigest.createdAt);
    addRow('user', 'next prompt', after);
    addRow('assistant', 'next answer', after + 1);

    await compactThread(ctx.repos, thread.id);

    const rows = ctx.repos.messages.list(thread.id);
    expect(rows.filter((message) => message.role === 'system')).toHaveLength(1);
    const handoff = buildHandoffDigest(rows) ?? '';
    // One summary section, not one per compact: the previous digest is carried inside.
    expect(handoff.split(HANDOFF_SUMMARY_HEADING)).toHaveLength(2);
    expect(handoff).toContain('Compacted 9 earlier messages.');
    expect(handoff).toContain('Compacted 2 earlier messages.');
    expect(handoff).not.toContain('- system:');
  });

  it('marks a digest partial when the carried digest cannot fit', async () => {
    const thread = await createTestThread(undefined, 'folder');
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const carried = `Compacted 99 earlier messages.\n${'q'.repeat(COMPACT_DIGEST_LIMIT - 40)}`;
    ctx.repos.messages.add({
      id: 'msg_old_digest',
      threadId: thread.id,
      role: 'system',
      content: carried,
      createdAt: new Date(base).toISOString(),
    });
    for (let row = 0; row < 10; row += 1) {
      ctx.repos.messages.add({
        id: `msg_row${row}_${row % 2 === 0 ? 'user' : 'assistant'}`,
        threadId: thread.id,
        role: row % 2 === 0 ? 'user' : 'assistant',
        content: `row ${row} ${'z'.repeat(40)}`,
        createdAt: new Date(base + (row + 1) * 1000).toISOString(),
      });
    }

    await compactThread(ctx.repos, thread.id);

    const digest = ctx.repos.messages
      .list(thread.id)
      .find((message) => message.role === 'system');
    expect(digest?.content).toContain('Summary truncated');
    expect(digest?.content.length).toBeLessThanOrEqual(COMPACT_DIGEST_LIMIT);
  });

  it('treats an empty or short thread as a no-op', async () => {
    const thread = await createTestThread(undefined, 'folder');

    expect(await compactThread(ctx.repos, thread.id)).toEqual({ removed: 0, kept: 0 });

    ctx.repos.messages.add({
      id: 'msg_turn_1_user',
      threadId: thread.id,
      role: 'user',
      content: 'only message',
      createdAt: new Date().toISOString(),
    });
    expect(await compactThread(ctx.repos, thread.id)).toEqual({ removed: 0, kept: 1 });
    expect(ctx.repos.messages.list(thread.id).map((message) => message.role)).toEqual(['user']);
  });
});

describe('threads on a remote machine', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = createTestContext();
    addTestProvider(ctx.repos);
    ctx.repos.providers.upsert({ id: 'prv_api', kind: 'anthropic', label: 'API provider', config: {} });
  });

  afterEach(() => {
    ctx.dispose();
  });

  function addMachine() {
    return ctx.repos.sshMachines.create({
      id: 'mach_test',
      label: 'vps',
      host: '203.0.113.5',
      port: 22,
      username: 'deploy',
      authMethod: 'password',
      keySource: null,
      keyPath: null,
      secretRef: 'ssh:mach_test',
      hasPassphrase: false,
      platform: 'linux',
      now: new Date().toISOString(),
    });
  }

  async function addRemoteProject() {
    addMachine();
    return ctx.repos.projects.add({
      id: 'prj_remote',
      name: 'remote app',
      path: '/srv/app',
      defaultBranch: 'main',
      createdAt: new Date().toISOString(),
      machineId: 'mach_test',
    });
  }

  it('forces folder mode for a remote project and refuses a worktree', async () => {
    const project = await addRemoteProject();
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_api',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'worktree',
    });
    expect(thread.worktreePath).toBe('/srv/app');
    expect(thread.branch).toBeNull();
    expect(thread.baseBranch).toBe('main');
  });

  it('refuses a CLI provider kind for a remote project', async () => {
    const project = await addRemoteProject();
    await expect(
      createThread(ctx.repos, {
        projectId: project.id,
        providerId: 'prv_test',
        modelId: 'model-x',
        executionMode: 'work',
        permissionMode: 'ask',
      }),
    ).rejects.toMatchObject({ code: 'provider-unavailable' });
  });

  it('allows an anthropic provider for a remote project', async () => {
    const project = await addRemoteProject();
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_api',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
    });
    expect(thread.providerId).toBe('prv_api');
  });

  it('applies the same refusal on a provider switch', async () => {
    const project = await addRemoteProject();
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_api',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
    });
    expect(() =>
      updateThread(ctx.repos, { id: thread.id, providerId: 'prv_test', modelId: 'model-y' }),
    ).toThrow();
  });
});
