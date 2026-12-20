import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addProject, addRemoteProject, listProjects, refreshProject, removeProject } from './projects.js';
import { addTestProvider, createTestContext, initRepo, type TestContext } from './test-support.js';
import { createThread } from './threads.js';

describe('projects service', () => {
  let ctx: TestContext;
  let repo: string;

  beforeEach(() => {
    ctx = createTestContext();
    repo = initRepo(join(ctx.env.root, 'demo-repo'));
  });

  afterEach(() => {
    ctx.dispose();
  });

  it('adds and lists a git repository', async () => {
    const project = await addProject(ctx.repos, repo);
    expect(project.name).toBe('demo-repo');
    expect(project.defaultBranch).toBe('main');
    // The stored path must equal the real path. Windows stores backslashes and compares
    // case-insensitively; posix compares exactly.
    const real = realpathSync.native(repo);
    if (process.platform === 'win32') {
      expect(project.path.toLowerCase()).toBe(real.replace(/\//g, '\\').toLowerCase());
    } else {
      expect(project.path).toBe(real);
    }
    expect(project.lastOpenedAt).not.toBeNull();
    expect(listProjects(ctx.repos).map((row) => row.id)).toEqual([project.id]);
  });

  it('rejects duplicates and non-repositories', async () => {
    await addProject(ctx.repos, repo);
    await expect(addProject(ctx.repos, repo)).rejects.toThrow('already added');

    const plain = join(ctx.env.root, 'plain');
    mkdirSync(plain, { recursive: true });
    await expect(addProject(ctx.repos, plain)).rejects.toThrow('not a git repository');
    await expect(addProject(ctx.repos, join(ctx.env.root, 'missing'))).rejects.toThrow(
      'does not exist',
    );
  });

  it('refreshes metadata without changing identity', async () => {
    const project = await addProject(ctx.repos, repo);
    const refreshed = await refreshProject(ctx.repos, project.id);
    expect(refreshed.id).toBe(project.id);
    expect(refreshed.name).toBe('demo-repo');
    expect(refreshed.defaultBranch).toBe('main');
    expect(refreshed.lastOpenedAt).not.toBeNull();
  });

  it('removes worktrees when asked and cascades threads', async () => {
    const project = await addProject(ctx.repos, repo);
    addTestProvider(ctx.repos);
    const thread = await createThread(ctx.repos, {
      projectId: project.id,
      providerId: 'prv_test',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      workspace: 'worktree',
    });
    const worktreePath = thread.worktreePath;
    expect(worktreePath).not.toBeNull();
    expect(existsSync(worktreePath ?? '')).toBe(true);

    await removeProject(ctx.repos, project.id, true);
    expect(ctx.repos.projects.get(project.id)).toBeUndefined();
    expect(ctx.repos.threads.list(project.id)).toHaveLength(0);
    expect(existsSync(worktreePath ?? '')).toBe(false);
  });

  it('removes a project with folder threads without deleting the checkout', async () => {
    const project = await addProject(ctx.repos, repo);
    addTestProvider(ctx.repos);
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

    await removeProject(ctx.repos, project.id, true);
    expect(ctx.repos.projects.get(project.id)).toBeUndefined();
    expect(existsSync(join(repo, 'README.md'))).toBe(true);
    expect(existsSync(join(repo, '.git'))).toBe(true);
  });
});

describe('remote projects', () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext();
  });

  afterEach(() => {
    ctx.dispose();
  });

  function addMachine(id = 'mach_prj') {
    return ctx.repos.sshMachines.create({
      id: id,
      label: 'vps',
      host: '203.0.113.20',
      port: 22,
      username: 'deploy',
      authMethod: 'password',
      keySource: null,
      keyPath: null,
      secretRef: `ssh:${id}`,
      hasPassphrase: false,
      platform: 'linux',
      now: '2026-12-21T10:00:00.000Z',
    });
  }

  it('adds a project on a machine without local checks', async () => {
    addMachine();
    const project = await addRemoteProject(ctx.repos, '/srv/app', 'mach_prj');
    expect(project.name).toBe('app');
    expect(project.path).toBe('/srv/app');
    expect(project.defaultBranch).toBe('main');
    expect(project.machineId).toBe('mach_prj');
    expect(existsSync('/srv/app')).toBe(false);
  });

  it('refuses an unknown machine, a relative path, and duplicates', async () => {
    addMachine();
    await expect(addRemoteProject(ctx.repos, '/srv/app', 'mach_none')).rejects.toMatchObject({
      code: 'not-found',
    });
    await expect(addRemoteProject(ctx.repos, 'srv/app', 'mach_prj')).rejects.toThrow(
      'absolute POSIX path',
    );
    await addRemoteProject(ctx.repos, '/srv/app', 'mach_prj');
    await expect(addRemoteProject(ctx.repos, '/srv/app', 'mach_prj')).rejects.toThrow(
      'already added',
    );
  });
});
