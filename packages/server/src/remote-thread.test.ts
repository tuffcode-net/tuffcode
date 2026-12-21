import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Repos } from './db/repos/index.js';
import { remoteMachineOf, requireLocalThread, remoteThreadRefusal } from './remote-thread.js';
import { createTestContext, type TestContext } from './test-support.js';

describe('remote thread guard', () => {
  let ctx: TestContext;
  let repos: Repos;
  const NOW = '2026-12-21T10:00:00.000Z';

  beforeEach(() => {
    ctx = createTestContext();
    repos = ctx.repos;
  });

  afterEach(() => {
    ctx.dispose();
  });

  function localProject() {
    const project = repos.projects.add({
      id: 'prj_local',
      name: 'local app',
      path: '/repo/local',
      defaultBranch: 'main',
      createdAt: NOW,
    });
    return { project, thread: repos.threads.create({
      id: 'thr_local',
      projectId: project.id,
      parentThreadId: null,
      title: 'local',
      providerId: 'prv',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: '/repo/local',
      branch: null,
      baseBranch: 'main',
      createdAt: NOW,
      updatedAt: NOW,
    }) };
  }

  it('returns the project for a local thread without refusing', () => {
    const { project, thread } = localProject();
    expect(requireLocalThread(repos, thread)).toEqual(project);
  });

  it('refuses a thread whose project carries a machine id', () => {
    repos.sshMachines.create({
      id: 'mach_x',
      label: 'vps',
      host: '203.0.113.9',
      port: 22,
      username: 'deploy',
      authMethod: 'password',
      keySource: null,
      keyPath: null,
      secretRef: 'ssh:mach_x',
      hasPassphrase: false,
      platform: 'linux',
      now: NOW,
    });
    repos.projects.add({
      id: 'prj_remote',
      name: 'remote app',
      path: '/srv/app',
      defaultBranch: 'main',
      createdAt: NOW,
      machineId: 'mach_x',
    });
    const thread = repos.threads.create({
      id: 'thr_remote',
      projectId: 'prj_remote',
      parentThreadId: null,
      title: 'remote',
      providerId: 'prv',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: '/srv/app',
      branch: null,
      baseBranch: 'main',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(() => requireLocalThread(repos, thread)).toThrow(
      remoteThreadRefusal('remote app'),
    );
    expect(() => requireLocalThread(repos, thread)).toThrow(
      'The agent can run git itself through its bash tool.',
    );
  });

  it('resolves the machine behind a remote thread', () => {
    repos.sshMachines.create({
      id: 'mach_y',
      label: 'vps two',
      host: '203.0.113.9',
      port: 2222,
      username: 'deploy',
      authMethod: 'key',
      keySource: 'text',
      keyPath: null,
      secretRef: 'ssh:mach_y',
      hasPassphrase: true,
      platform: 'darwin',
      now: NOW,
    });
    repos.projects.add({
      id: 'prj_remote',
      name: 'remote app',
      path: '/srv/app',
      defaultBranch: 'main',
      createdAt: NOW,
      machineId: 'mach_y',
    });
    const thread = repos.threads.create({
      id: 'thr_remote',
      projectId: 'prj_remote',
      parentThreadId: null,
      title: 'remote',
      providerId: 'prv',
      modelId: 'model-x',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: '/srv/app',
      branch: null,
      baseBranch: 'main',
      createdAt: NOW,
      updatedAt: NOW,
    });
    const resolved = remoteMachineOf(repos, thread.id);
    expect(resolved?.machine?.label).toBe('vps two');
    expect(resolved?.machine?.platform).toBe('darwin');
    expect(resolved?.project.machineId).toBe('mach_y');
  });

  it('returns null for a local thread', () => {
    localProject();
    expect(remoteMachineOf(repos, 'thr_local')).toBeNull();
  });
});
